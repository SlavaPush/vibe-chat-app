import { ApiRequestError, isNetworkError, type ApiClient } from '@/api/client'
import type { ApiError, Message, MessageList, Run, RunEvent, RunEventType, RunStatus, Session, SessionRequest } from '@/api/types'
import type { SendResult } from './assistantAdapter'
import {
  activeRunId,
  hasActiveRun,
  NO_CONVERSATION,
  pendingMessageId,
  QUEUE_LIMIT,
  type ChatState,
  type ChatStore,
  type QueuedMessage,
  type QueuePause,
  type StoredQueue,
} from './conversations'
import { activeConversationKey, readLocal, writeLocal } from './drafts'
import { LOGIN_KEY, readModel, readQueue, writeModel, writeQueue } from './queueStorage'

const EVENT_TYPES: RunEventType[] = [
  'accepted',
  'checks_passed',
  'refusal',
  'check_unavailable',
  'model_selected',
  'model_switched',
  'text_delta',
  'asset_ready',
  'completed',
  'failed',
]
const TERMINAL_EVENTS = new Set<RunEventType>(['completed', 'refusal', 'check_unavailable', 'failed'])
const RESUME_DELAYS = [1000, 2000, 5000, 10000, 15000]
const PAUSE_STATUSES = new Set<RunStatus>(['failed', 'cancelled', 'check_unavailable'])

export type EventSourceFactory = (url: string) => EventSource

function userMessage(run: Run, text: string): Message {
  return {
    id: run.user_message_id,
    conversation_id: run.conversation_id,
    role: 'user',
    kind: null,
    text,
    run_id: run.id,
    effective_model: null,
    effort: null,
    asset: null,
    created_at: run.created_at,
  }
}

function isActive(status: RunStatus | undefined): boolean {
  return status === 'queued' || status === 'running'
}

export function createChatController(
  store: ChatStore,
  api: ApiClient,
  openEvents: EventSourceFactory = (url) => new EventSource(url),
) {
  const sources = new Map<string, EventSource>()
  const retries = new Set<number>()
  const loading = new Map<string, Promise<void>>()
  let loginId = readLocal(LOGIN_KEY)
  let previousQueue: Pick<StoredQueue, 'expires_at' | 'loginId'> | null = null
  let generation = 0
  let restoring = false
  let creating: Promise<string | null> | null = null
  let createFailure: { key: string; error: ApiError } | null = null
  let persisted: Pick<ChatState, 'queue' | 'queuePause' | 'trackedRunId'> | null = null
  let persistedModel = ''
  let catalogRequest = 0

  store.subscribe(() => {
    const { session, queue, queuePause, trackedRunId, selectedModel, pendingModel } = store.getState()
    if (!session) {
      persisted = null
      persistedModel = ''
      return
    }
    const model = pendingModel || selectedModel
    if (model !== persistedModel) {
      persistedModel = model
      writeModel(session.user_id, model, { expires_at: session.expires_at, loginId })
    }
    if (
      persisted &&
      persisted.queue === queue &&
      persisted.queuePause === queuePause &&
      persisted.trackedRunId === trackedRunId
    ) {
      return
    }
    persisted = { queue, queuePause, trackedRunId }
    if (queuePause?.reason !== 'session_changed') previousQueue = null
    writeQueue(session.user_id, {
      items: queue,
      pause: queuePause,
      trackedRunId,
      ...(previousQueue ?? { expires_at: session.expires_at, loginId }),
    })
  })

  function close(runId: string) {
    sources.get(runId)?.close()
    sources.delete(runId)
  }

  function rememberActive(id: string) {
    const userId = store.getState().session?.user_id
    if (userId) writeLocal(activeConversationKey(userId), id)
  }

  function resetSession() {
    generation += 1
    restoring = false
    creating = null
    createFailure = null
    persisted = null
    persistedModel = ''
    previousQueue = null
    for (const runId of [...sources.keys()]) close(runId)
    for (const timer of retries) window.clearTimeout(timer)
    retries.clear()
    loading.clear()
  }

  function signOut() {
    resetSession()
    store.signOut()
  }

  function handleError(error: unknown, conversationId?: string | null) {
    if (!(error instanceof ApiRequestError)) throw error
    if (error.status === 401) {
      signOut()
      return
    }
    if (conversationId !== undefined) store.setError(conversationId ?? NO_CONVERSATION, error.error)
  }

  function pauseQueue(pause: QueuePause) {
    const { queue, queuePause } = store.getState()
    if (queue.length > 0 && queuePause?.reason !== 'session_changed') store.pauseQueue(pause)
  }

  function finishRun(runId: string, status: RunStatus) {
    if (store.getState().trackedRunId === runId) store.setTrackedRun(null)
    if (PAUSE_STATUSES.has(status)) pauseQueue({ reason: status as QueuePause['reason'] })
    pump()
  }

  function subscribe(runId: string) {
    if (sources.has(runId)) return
    const lastSeq = store.getState().runs[runId]?.lastSeq ?? 0
    const query = lastSeq > 0 ? `?after_seq=${lastSeq}` : ''
    const source = openEvents(`/api/runs/${runId}/events${query}`)
    sources.set(runId, source)
    const onEvent = (message: MessageEvent<string>) => {
      if (sources.get(runId) !== source) return
      const event = JSON.parse(message.data) as RunEvent
      store.dispatch(event)
      if (!TERMINAL_EVENTS.has(event.type)) return
      close(runId)
      const status = store.getState().runs[runId]?.status
      if (status && !isActive(status)) finishRun(runId, status)
    }
    for (const type of EVENT_TYPES) source.addEventListener(type, onEvent as EventListener)
    source.onerror = () => {
      if (source.readyState !== EventSource.CLOSED || sources.get(runId) !== source) return
      close(runId)
      scheduleResume(runId, generation, 0)
    }
  }

  function scheduleResume(runId: string, session: number, attempt: number) {
    const timer = window.setTimeout(() => {
      retries.delete(timer)
      void resume(runId, session, attempt)
    }, RESUME_DELAYS[Math.min(attempt, RESUME_DELAYS.length - 1)])
    retries.add(timer)
  }

  async function resume(runId: string, session: number, attempt: number) {
    if (session !== generation || sources.has(runId)) return
    try {
      const run = await api.run(runId)
      if (session !== generation || sources.has(runId)) return
      if (isActive(run.status)) {
        subscribe(runId)
        return
      }
      const list = await api.messages(run.conversation_id)
      if (session !== generation || sources.has(runId)) return
      applyHistory(run.conversation_id, list)
      finishRun(runId, run.status)
    } catch (error) {
      if (session !== generation) return
      if (!(error instanceof ApiRequestError)) throw error
      if (error.status === 401) signOut()
      else if (error.status === 0 || error.status >= 500) scheduleResume(runId, session, attempt + 1)
    }
  }

  function applyHistory(id: string, list: MessageList) {
    store.loadMessages(id, list)
    if (list.active_run_id) {
      close(list.active_run_id)
      subscribe(list.active_run_id)
    }
  }

  async function fetchConversation(id: string) {
    const session = generation
    try {
      const list = await api.messages(id)
      if (session === generation && !store.getState().loaded[id]) applyHistory(id, list)
    } catch (error) {
      if (session === generation) handleError(error, id)
    }
  }

  function loadConversation(id: string): Promise<void> {
    if (store.getState().loaded[id]) return Promise.resolve()
    let pending = loading.get(id)
    if (!pending) {
      pending = fetchConversation(id).finally(() => {
        if (loading.get(id) === pending) loading.delete(id)
      })
      loading.set(id, pending)
    }
    return pending
  }

  async function loadConversations(current: number) {
    let id: string | undefined
    try {
      const list = await api.conversations()
      if (current !== generation) return
      store.setConversations(list.items)
      store.setError(NO_CONVERSATION, undefined)
      const { activeConversationId, session } = store.getState()
      const saved = session ? readLocal(activeConversationKey(session.user_id)) : ''
      id = activeConversationId ?? list.items.find((item) => item.id === saved)?.id ?? list.items[0]?.id
      if (id) store.selectConversation(id)
    } catch (error) {
      if (current === generation) handleError(error, null)
    } finally {
      if (current === generation) store.finishSessionCheck()
    }
    if (id) await loadConversation(id)
  }

  async function restoreTrackedRun(session: number) {
    const runId = store.getState().trackedRunId
    if (!runId) return
    let run: Run
    try {
      run = await api.run(runId)
    } catch (error) {
      if (session !== generation) return
      if (!(error instanceof ApiRequestError)) throw error
      if (error.status === 401) signOut()
      else pauseQueue({ reason: 'request_failed', error: error.error })
      return
    }
    if (session !== generation) return
    if (isActive(run.status)) {
      await loadConversation(run.conversation_id)
      if (session !== generation) return
      const known = store.getState().runs[runId]?.status
      if (isActive(known)) {
        subscribe(runId)
        return
      }
      if (!known) {
        store.setTrackedRun(null)
        pauseQueue({ reason: 'request_failed', error: store.getState().errors[run.conversation_id] })
        return
      }
      finishRun(runId, known)
      return
    }
    finishRun(runId, run.status)
  }

  async function restoreQueue(current: Session, newLogin = false) {
    if (newLogin) resetSession()
    restoring = true
    loginId = readLocal(LOGIN_KEY)
    const stored = readQueue(current.user_id)
    if (stored.items.length && (newLogin || stored.expires_at !== current.expires_at || stored.loginId !== loginId)) {
      previousQueue = { expires_at: stored.expires_at, loginId: stored.loginId }
      stored.pause = { reason: 'session_changed' }
    }
    store.signIn(current, stored, newLogin ? '' : readModel(current.user_id, { expires_at: current.expires_at, loginId }))
    const session = generation
    await loadConversations(session)
    if (session !== generation) return
    await restoreTrackedRun(session)
    if (session !== generation) return
    restoring = false
    pump()
  }

  async function submitRun(item: QueuedMessage, queued: boolean, session: number): Promise<Run | null> {
    const body = { text: item.text, model: item.model, idempotency_key: item.idempotencyKey }
    for (let attempt = 0; ; attempt++) {
      if (queued) {
        const current = await api.me()
        if (session !== generation) return null
        const state = store.getState()
        if (
          current.user_id !== state.session?.user_id ||
          current.expires_at !== state.session.expires_at ||
          current.csrf_token !== state.session.csrf_token ||
          readLocal(LOGIN_KEY) !== loginId
        ) {
          await restoreQueue(current, true)
          return null
        }
        if (state.queue[0] !== item || state.queuePause || hasActiveRun(state)) return null
      }
      if (attempt === 0) store.addPendingMessage(item)
      try {
        return await api.createRun(item.conversationId, body)
      } catch (error) {
        if (session !== generation) return null
        if (attempt > 0 || !isNetworkError(error)) throw error
      }
    }
  }

  async function createRunFor(item: QueuedMessage, queued = false): Promise<Run | null> {
    const session = generation
    await loadConversation(item.conversationId)
    if (session !== generation) return null
    if (!store.getState().loaded[item.conversationId] || hasActiveRun(store.getState())) return null
    let run: Run | null = null
    try {
      run = await submitRun(item, queued, session)
    } finally {
      if (!run && session === generation) store.removePendingMessage(item)
    }
    if (!run || session !== generation) return run
    const known = store.getState().runs[run.id]?.status
    store.startRun(run, userMessage(run, item.text), pendingMessageId(item))
    if (known && !isActive(known)) {
      if (PAUSE_STATUSES.has(known)) pauseQueue({ reason: known as QueuePause['reason'] })
    } else {
      store.setTrackedRun(run.id)
      subscribe(run.id)
    }
    api
      .conversations()
      .then((list) => {
        if (session === generation) store.setConversations(list.items)
      })
      .catch(() => {})
    return run
  }

  function newItem(conversationId: string, text: string): QueuedMessage {
    return {
      id: crypto.randomUUID(),
      conversationId,
      text,
      model: store.getState().selectedModel,
      idempotencyKey: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    }
  }

  function pump() {
    const state = store.getState()
    const head = state.queue[0]
    if (!head || restoring || !state.session || state.queuePause || isRunBusy(state)) return
    const session = generation
    store.setSending(true, head.id)
    void createRunFor(head, true)
      .then((run) => {
        if (session !== generation) return
        if (run) {
          store.removeQueued(head.id)
          return
        }
        if (!store.getState().loaded[head.conversationId]) {
          pauseQueue({ reason: 'request_failed', error: store.getState().errors[head.conversationId] })
        }
      })
      .catch((error: unknown) => {
        if (session !== generation) return
        if (!(error instanceof ApiRequestError)) throw error
        if (error.status === 401) signOut()
        else pauseQueue({ reason: 'request_failed', error: error.error })
      })
      .finally(() => {
        if (session !== generation) return
        store.setSending(false)
        pump()
      })
  }

  function isRunBusy(state: ChatState): boolean {
    return state.sending || hasActiveRun(state) || state.trackedRunId !== null
  }

  function ensureConversation(): Promise<string | null> {
    const id = store.getState().activeConversationId
    if (id) return Promise.resolve(id)
    if (!creating) {
      const session = generation
      const pending: Promise<string | null> = api
        .createConversation()
        .then((conversation) => {
          if (session !== generation) return null
          store.addConversation(conversation)
          rememberActive(conversation.id)
          return conversation.id
        })
        .finally(() => {
          if (creating === pending) creating = null
        })
      creating = pending
    }
    return creating
  }

  async function enqueue(text: string): Promise<SendResult> {
    const activeId = store.getState().activeConversationId
    if (store.getState().queue.length >= QUEUE_LIMIT) return { sent: false, conversationId: activeId }
    const item = newItem(activeId ?? NO_CONVERSATION, text)
    const session = generation
    let conversationId: string | null
    try {
      conversationId = await ensureConversation()
    } catch (error) {
      if (session === generation) handleError(error, activeId)
      return { sent: false, conversationId: activeId }
    }
    if (session !== generation || !conversationId) return { sent: false, conversationId: activeId }
    if (store.getState().queue.length >= QUEUE_LIMIT) return { sent: false, conversationId }
    store.enqueue({ ...item, conversationId })
    pump()
    return { sent: true, conversationId }
  }

  function resumeQueue() {
    store.resumeQueue()
    const runId = store.getState().trackedRunId
    if (!runId || restoring || sources.has(runId)) {
      pump()
      return
    }
    const session = generation
    restoring = true
    void restoreTrackedRun(session).finally(() => {
      if (session !== generation) return
      restoring = false
      pump()
    })
  }

  return {
    async start() {
      resetSession()
      const session = generation
      const request = ++catalogRequest
      api
        .models()
        .then((catalog) => {
          if (request === catalogRequest) store.setModels(catalog.items)
        })
        .catch(() => {})
      store.checkSession()
      let current: Session
      try {
        current = await api.me()
      } catch (error) {
        if (session !== generation) return
        if (!(error instanceof ApiRequestError)) throw error
        if (error.status === 401) signOut()
        else store.finishSessionCheck(error.error)
        return
      }
      if (session === generation) await restoreQueue(current)
    },

    async signIn(credentials: SessionRequest) {
      const session = generation
      const current = await api.createSession(credentials)
      if (session !== generation) return
      writeLocal(LOGIN_KEY, crypto.randomUUID())
      await restoreQueue(current, true)
    },

    async signOutUser() {
      const session = generation
      const activeId = store.getState().activeConversationId
      try {
        await api.logout()
      } catch (error) {
        if (session === generation) handleError(error, activeId)
        return
      }
      if (session !== generation) return
      writeLocal(LOGIN_KEY, crypto.randomUUID())
      signOut()
    },

    async selectConversation(id: string) {
      store.selectConversation(id)
      rememberActive(id)
      await loadConversation(id)
    },

    async createConversation() {
      const session = generation
      const key = store.getState().activeConversationId ?? NO_CONVERSATION
      try {
        const conversation = await api.createConversation()
        if (session !== generation) return
        if (createFailure && store.getState().errors[createFailure.key] === createFailure.error) {
          store.setError(createFailure.key, undefined)
        }
        createFailure = null
        store.addConversation(conversation)
        rememberActive(conversation.id)
      } catch (error) {
        if (session !== generation) return
        handleError(error, key)
        const stored = store.getState().errors[key]
        if (error instanceof ApiRequestError && stored === error.error) createFailure = { key, error: stored }
      }
    },

    async renameConversation(id: string, title: string) {
      const session = generation
      try {
        const conversation = await api.renameConversation(id, title)
        if (session === generation) store.upsertConversation(conversation)
      } catch (error) {
        if (session === generation) handleError(error, id)
      }
    },

    async send(text: string): Promise<SendResult> {
      const state = store.getState()
      if (!state.session) return { sent: false, conversationId: null }
      if (restoring || isRunBusy(state) || state.queue.length > 0) return enqueue(text)
      let conversationId = state.activeConversationId
      const item = newItem(conversationId ?? NO_CONVERSATION, text)
      const session = generation
      store.setSending(true)
      try {
        if (!conversationId) {
          store.addPendingMessage(item)
          try {
            conversationId = await ensureConversation()
          } finally {
            if (!conversationId && session === generation) store.removePendingMessage(item)
          }
          if (!conversationId || session !== generation) return { sent: false, conversationId }
        }
        const run = await createRunFor({ ...item, conversationId })
        return { sent: run !== null, conversationId }
      } catch (error) {
        if (session !== generation) return { sent: false, conversationId }
        if (error instanceof ApiRequestError && error.status !== 401) {
          pauseQueue({ reason: 'request_failed', error: error.error })
        }
        handleError(error, conversationId)
        return { sent: false, conversationId }
      } finally {
        if (session === generation) {
          store.setSending(false)
          pump()
        }
      }
    },

    async cancel() {
      const session = generation
      const state = store.getState()
      const runId = activeRunId(state)
      if (!runId) return
      try {
        await api.cancelRun(runId)
      } catch (error) {
        if (session === generation) handleError(error, state.activeConversationId)
      }
    },

    removeQueued(id: string) {
      store.removeQueued(id)
    },

    resumeQueue,

    loadAssetUrl: (id: string) => api.assetUrl(id),
  }
}

export type ChatController = ReturnType<typeof createChatController>
