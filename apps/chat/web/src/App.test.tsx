import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiRequestError, type ApiClient } from '@/api/client'
import { contractExamples } from '@/mocks/contract-examples'
import { createChatController, type ChatController } from '@/store/chatController'
import { createChatStore, initialChatState, NO_CONVERSATION } from '@/store/conversations'
import { activeConversationKey, draftKey } from '@/store/drafts'
import { readQueue } from '@/store/queueStorage'
import { watchVersion } from '@/store/versionWatch'
import { CONVERSATION_ID, switchedRunEvents, testRun, testState } from '@/test/fixtures'
import App from './App'

function fakeController(overrides: Partial<ChatController> = {}): ChatController {
  return {
    start: vi.fn(),
    signIn: vi.fn(),
    signOutUser: vi.fn(),
    selectConversation: vi.fn(),
    createConversation: vi.fn(),
    renameConversation: vi.fn(),
    send: vi.fn(),
    cancel: vi.fn(),
    removeQueued: vi.fn(),
    resumeQueue: vi.fn(),
    loadAssetUrl: () => new Promise(() => {}),
    ...overrides,
  }
}

describe('App', () => {
  it('после загрузки показывает ошибку последнего задания и отметку незавершённого ответа', async () => {
    const store = createChatStore(testState())
    const { run, userMessage } = testRun('run-partial')
    act(() =>
      store.loadMessages(CONVERSATION_ID, {
        items: [userMessage, { ...userMessage, id: 'answer', role: 'assistant', text: 'Потоки ' }],
        active_run_id: null,
        runs: [
          {
            ...run,
            status: 'failed',
            assistant_message_id: 'answer',
            error: {
              code: 'provider_outcome_unknown',
              message: 'Исход запроса к модели неизвестен.',
              retryable: false,
              operation_id: 'op_partial',
            },
          },
        ],
      }),
    )
    render(<App store={store} controller={fakeController()} />)

    const answer = await screen.findByRole('article', { name: 'Ответ ассистента' })
    expect(within(answer).getByText('Ответ не завершён')).toBeInTheDocument()
    const alert = screen.getByRole('alert')
    expect(within(alert).getByText('Ответ не завершён')).toBeInTheDocument()
    expect(alert).toHaveTextContent('Исход запроса к модели неизвестен.')
    expect(alert).not.toHaveTextContent('op_partial')
    expect(screen.queryByText(/Код операции/)).not.toBeInTheDocument()
  })

  it('показывает версию приложения в списке диалогов', () => {
    const store = createChatStore(testState())
    render(<App store={store} controller={fakeController()} version="v-test" />)
    const aside = screen.getByRole('navigation', { name: 'Диалоги' }).closest('aside')!
    expect(within(aside).getByText('Версия: v-test')).toBeInTheDocument()
  })

  it('показывает название среды рядом с версией', () => {
    const store = createChatStore(testState())
    render(<App store={store} controller={fakeController()} version="v-test" environment="prod" />)
    const aside = screen.getByRole('navigation', { name: 'Диалоги' }).closest('aside')!
    expect(within(aside).getByText('Версия: v-test · Среда: prod')).toBeInTheDocument()
  })

  it('в шапке после входа есть кнопка «О приложении», открывающая раздел', async () => {
    const store = createChatStore(testState())
    render(<App store={store} controller={fakeController()} />)
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!
    fireEvent.click(within(header).getByRole('button', { name: 'О приложении' }))
    expect(await screen.findByRole('dialog', { name: 'О приложении' })).toBeInTheDocument()
  })

  it('в шапке есть кнопка «Выйти», которая завершает сеанс через контроллер', () => {
    const signOutUser = vi.fn()
    const store = createChatStore(testState())
    render(<App store={store} controller={fakeController({ signOutUser })} />)
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!
    fireEvent.click(within(header).getByRole('button', { name: 'Выйти' }))
    expect(signOutUser).toHaveBeenCalledTimes(1)
  })

  it('после выхода из сеанса показывает экран входа', async () => {
    const logout = vi.fn().mockResolvedValue({})
    const api = { logout } as unknown as ApiClient
    const store = createChatStore(testState())
    const controller = createChatController(store, api)
    render(<App store={store} controller={controller} />)
    act(() => store.selectModel('claude-haiku-5-5'))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Выйти' })))
    expect(logout).toHaveBeenCalledTimes(1)
    expect(store.getState().session).toBeNull()
    expect(store.getState().selectedModel).toBe('auto')
    expect(screen.getByLabelText('Логин')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Выйти' })).not.toBeInTheDocument()
  })

  it('после входа другого пользователя в той же вкладке показывает только его диалоги и черновики', async () => {
    const state = testState()
    const first = state.session!
    const second = { ...first, user_id: 'second-user' }
    const { run, userMessage } = testRun('run-first')
    const other = { ...state.conversations[0], id: 'other', title: 'Диалог второго пользователя' }
    const api = {
      logout: vi.fn().mockResolvedValue({}),
      createSession: vi.fn().mockResolvedValue(second),
      conversations: vi.fn().mockResolvedValue({ items: [other] }),
      messages: vi.fn().mockResolvedValue({ items: [], active_run_id: null, runs: [] }),
      createRun: vi.fn(),
    } as unknown as ApiClient
    const store = createChatStore(state)
    const controller = createChatController(store, api)
    store.startRun(run, userMessage)
    store.selectModel('claude-haiku-5-5')
    await controller.selectConversation(CONVERSATION_ID)
    await controller.send('Очередь первого')
    store.pauseQueue({ reason: 'failed' })
    window.localStorage.setItem(draftKey(second.user_id, other.id), 'Свой черновик')
    render(<App store={store} controller={controller} />)
    const composer = () => screen.getByRole('textbox', { name: 'Сообщение' })
    const model = () => screen.getByRole('combobox', { name: 'Модель' })
    fireEvent.change(composer(), { target: { value: 'Черновик первого' } })
    expect(screen.getByText(userMessage.text)).toBeVisible()
    expect(screen.getByText('Очередь первого')).toBeVisible()
    expect(model()).toHaveTextContent('Claude Haiku 5.5')
    expect(document.title).toContain(state.conversations[0].title)

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Выйти' })))
    expect(document.title).toBe('vibe-chat')
    const credentials = contractExamples.SessionRequest[0]
    fireEvent.change(screen.getByLabelText('Логин'), { target: { value: credentials.login } })
    fireEvent.change(screen.getByLabelText('Пароль'), { target: { value: credentials.password } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Войти' })))

    expect(store.getState().session).toEqual(second)
    expect(screen.getByRole('heading', { name: other.title })).toBeVisible()
    expect(document.title).toBe(`${other.title} — vibe-chat`)
    expect(screen.queryByText(state.conversations[0].title)).not.toBeInTheDocument()
    expect(screen.queryByText(userMessage.text)).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Очередь сообщений' })).not.toBeInTheDocument()
    expect(composer()).toHaveValue('Свой черновик')
    expect(model()).toHaveTextContent('Авто')
    expect(store.getState().messages).toEqual({ [other.id]: [] })
    expect(store.getState().runs).toEqual({})
    expect(api.createRun).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(activeConversationKey(first.user_id))).toBe(CONVERSATION_ID)
    expect(window.localStorage.getItem(draftKey(first.user_id, CONVERSATION_ID))).toBe('Черновик первого')
    expect(readQueue(first.user_id).items[0].text).toBe('Очередь первого')
    window.localStorage.clear()
  })

  it('ссылка быстрого перехода переводит фокус на поле «Сообщение»', () => {
    const store = createChatStore(testState())
    render(<App store={store} controller={fakeController()} />)
    const link = screen.getByRole('link', { name: 'Перейти к полю сообщения' })
    expect(link).toHaveAttribute('href', '#composer-input')
    link.focus()
    expect(link).toHaveFocus()
    fireEvent.click(link)
    expect(screen.getByRole('textbox', { name: 'Сообщение' })).toHaveFocus()
  })

  it('без диалогов показывает пустое состояние списка и экрана', () => {
    const store = createChatStore({
      ...testState(),
      conversations: [],
      activeConversationId: null,
      messages: {},
      loaded: {},
    })
    render(<App store={store} controller={fakeController()} />)
    expect(
      screen.getByText('Диалогов пока нет. Диалог создаётся при отправке первого сообщения.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Напишите сообщение, чтобы начать диалог.')).toBeInTheDocument()
    expect(screen.queryByText('Сообщений пока нет. Напишите первый запрос.')).not.toBeInTheDocument()
  })

  it('при сетевой ошибке загрузки списка показывает уведомление без пустого состояния', async () => {
    const api = {
      models: vi.fn().mockResolvedValue({ items: [] }),
      me: vi.fn().mockResolvedValue(testState().session),
      conversations: vi
        .fn()
        .mockRejectedValue(
          new ApiRequestError(
            { code: 'service_unavailable', message: 'Нет соединения с сервером. Повторите позже.', retryable: true, operation_id: 'network' },
            0,
          ),
        ),
    } as unknown as ApiClient
    const store = createChatStore(initialChatState())
    const controller = createChatController(store, api)
    render(<App store={store} controller={controller} />)
    await act(() => controller.start())

    const alert = screen.getByRole('alert')
    expect(within(alert).getByText('Нет связи с сервером')).toBeInTheDocument()
    expect(alert).toHaveTextContent('Нет соединения с сервером. Повторите позже.')
    expect(screen.queryByText(/Диалогов пока нет/)).not.toBeInTheDocument()
  })

  it('ошибка создания диалога видна на текущем экране и исчезает после успешного создания', async () => {
    const created = { ...testState().conversations[0], id: 'created-conversation', title: 'Новый' }
    const createConversation = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiRequestError(
          { code: 'internal_error', message: 'Не удалось создать диалог.', retryable: true, operation_id: 'op_create' },
          500,
        ),
      )
      .mockResolvedValueOnce(created)
    const api = {
      models: vi.fn().mockResolvedValue({ items: [] }),
      me: vi.fn().mockResolvedValue(testState().session),
      conversations: vi.fn().mockResolvedValue({ items: [] }),
      createConversation,
      messages: vi.fn().mockResolvedValue({ items: [], active_run_id: null, runs: [] }),
    } as unknown as ApiClient
    const store = createChatStore(initialChatState())
    const controller = createChatController(store, api)
    render(<App store={store} controller={controller} />)
    await act(() => controller.start())

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Новый диалог' })))
    const alert = screen.getByRole('alert')
    expect(within(alert).getByText('Ошибка сервера')).toBeInTheDocument()
    expect(alert).not.toHaveTextContent('op_create')

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Новый диалог' })))
    expect(screen.getByRole('heading', { name: 'Новый' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(store.getState().errors[NO_CONVERSATION]).toBeUndefined()
    window.localStorage.clear()
  })

  it('переименовывает диалог по Enter и отменяет по Escape', () => {
    const renameConversation = vi.fn()
    const store = createChatStore(testState())
    render(<App store={store} controller={fakeController({ renameConversation })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Переименовать диалог «Тестовый диалог»' }))
    const input = screen.getByRole('textbox', { name: 'Название диалога' })
    fireEvent.change(input, { target: { value: 'Отменённое' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(renameConversation).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Переименовать диалог «Тестовый диалог»' }))
    const again = screen.getByRole('textbox', { name: 'Название диалога' })
    fireEvent.change(again, { target: { value: 'Кот в скафандре' } })
    fireEvent.keyDown(again, { key: 'Enter' })
    expect(renameConversation).toHaveBeenCalledWith(CONVERSATION_ID, 'Кот в скафандре')
  })

  it('при новой версии сервера показывает уведомление, не перезагружая страницу и сохраняя черновик', async () => {
    const store = createChatStore(testState())
    render(<App store={store} controller={fakeController()} />)
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(composer, { target: { value: 'Недописанный вопрос' } })

    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ version: 'v2' }), { status: 200 }))
    const stop = watchVersion('v1', store.showUpdate, fetchImpl)
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })

    const dialog = await screen.findByRole('dialog', { name: 'Доступна новая версия' })
    expect(dialog).toHaveAccessibleDescription(
      'Обновите страницу, чтобы получить изменения. Черновик сообщения и история диалогов сохранятся.',
    )
    expect(within(dialog).getByRole('button', { name: 'Обновить страницу' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Позже' })).toHaveFocus()
    expect(screen.queryByText('Доступна новая версия.')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Сообщение', hidden: true })).toBe(composer)
    expect(composer).toHaveValue('Недописанный вопрос')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Позже' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByText('Доступна новая версия.')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Сообщение' })).toBe(composer)
    expect(composer).toHaveValue('Недописанный вопрос')
    expect(window.localStorage.getItem(draftKey('test-user', CONVERSATION_ID))).toBe('Недописанный вопрос')
    stop()
    window.localStorage.clear()
  })

  it.each([
    ['кнопкой «Позже»', (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole('button', { name: 'Позже' }))],
    ['по Escape', (dialog: HTMLElement) => fireEvent.keyDown(dialog, { key: 'Escape' })],
  ])('окно новой версии закрывается %s, возвращает фокус и больше не открывается', async (_, close) => {
    const store = createChatStore(testState())
    render(<App store={store} controller={fakeController()} />)
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    composer.focus()
    act(() => store.showUpdate())

    const dialog = await screen.findByRole('dialog', { name: 'Доступна новая версия' })
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Позже' })).toHaveFocus())
    close(dialog)

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(composer).toHaveFocus()
    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent('Доступна новая версия.')
    expect(within(notice).getByRole('button', { name: 'Обновить страницу' })).toBeInTheDocument()

    act(() => store.showUpdate())
    const { run, userMessage } = testRun('run-after-dismiss')
    act(() => store.startRun(run, userMessage))
    act(() => store.dispatch(switchedRunEvents(run.id).at(-1)!))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it.each(['queued', 'running'] as const)(
    'при задании в статусе %s окно новой версии ждёт завершения задания',
    async (status) => {
      const store = createChatStore(testState())
      render(<App store={store} controller={fakeController()} />)
      const { run, userMessage } = testRun(`run-${status}`)
      act(() => {
        if (status === 'queued') {
          store.startRun(run, userMessage)
        } else {
          store.loadMessages(CONVERSATION_ID, {
            items: [userMessage],
            active_run_id: run.id,
            runs: [{ ...run, status }],
          })
        }
      })
      act(() => store.showUpdate())

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.getByText('Доступна новая версия.')).toBeInTheDocument()

      act(() => store.dispatch(switchedRunEvents(run.id).at(-1)!))
      expect(await screen.findByRole('dialog', { name: 'Доступна новая версия' })).toBeInTheDocument()
    },
  )

  it('пока сообщение отправляется, окно новой версии не открывается', async () => {
    const store = createChatStore(testState())
    render(<App store={store} controller={fakeController()} />)
    act(() => store.setSending(true))
    act(() => store.showUpdate())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    act(() => store.setSending(false))
    expect(await screen.findByRole('dialog', { name: 'Доступна новая версия' })).toBeInTheDocument()
  })

  it('кнопка «Обновить страницу» в окне новой версии перезагружает страницу', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    try {
      const store = createChatStore(testState())
      render(<App store={store} controller={fakeController()} />)
      act(() => store.showUpdate())
      const dialog = await screen.findByRole('dialog', { name: 'Доступна новая версия' })
      expect(reload).not.toHaveBeenCalled()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Обновить страницу' }))
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('после перезагрузки восстанавливает выбранный диалог и его черновик', async () => {
    const first = testState().conversations[0]
    const other = { ...first, id: 'other-conversation', title: 'Другой' }
    const api = {
      models: vi.fn().mockResolvedValue({ items: [] }),
      me: vi.fn().mockResolvedValue(testState().session),
      conversations: vi.fn().mockResolvedValue({ items: [first, other] }),
      messages: vi.fn().mockResolvedValue({ items: [], active_run_id: null, runs: [] }),
    } as unknown as ApiClient
    const open = async () => {
      const store = createChatStore(initialChatState())
      const controller = createChatController(store, api)
      const view = render(<App store={store} controller={controller} />)
      await act(() => controller.start())
      return view
    }

    const page = await open()
    await act(() => fireEvent.click(screen.getByRole('button', { name: 'Другой' })))
    fireEvent.change(screen.getByRole('textbox', { name: 'Сообщение' }), { target: { value: 'Черновик второго' } })
    await waitFor(() =>
      expect(window.localStorage.getItem(draftKey('test-user', other.id))).toBe('Черновик второго'),
    )
    page.unmount()

    await open()
    expect(screen.getByRole('heading', { name: 'Другой' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Сообщение' })).toHaveValue('Черновик второго'))
    window.localStorage.clear()
  })

  it('после обновления вкладки показывает выбранную модель, а до загрузки каталога — «Авто»', async () => {
    const catalog = contractExamples.ModelCatalog[0]
    let resolveModels: (value: typeof catalog) => void = () => {}
    const api = {
      models: vi
        .fn()
        .mockResolvedValueOnce(catalog)
        .mockReturnValueOnce(new Promise((resolve) => (resolveModels = resolve))),
      me: vi.fn().mockResolvedValue(testState().session),
      conversations: vi.fn().mockResolvedValue({ items: testState().conversations }),
      messages: vi.fn().mockResolvedValue({ items: [], active_run_id: null, runs: [] }),
    } as unknown as ApiClient
    const open = async () => {
      const store = createChatStore(initialChatState())
      const controller = createChatController(store, api)
      const view = render(<App store={store} controller={controller} />)
      await act(() => controller.start())
      return view
    }
    const model = () => screen.getByRole('combobox', { name: 'Модель' })

    const page = await open()
    fireEvent.click(model())
    fireEvent.click(await screen.findByRole('option', { name: 'Claude Haiku 5.5' }))
    await waitFor(() => expect(model()).toHaveTextContent('Claude Haiku 5.5'))
    page.unmount()

    await open()
    expect(model()).toHaveTextContent('Авто')
    await act(async () => resolveModels(catalog))
    expect(model()).toHaveTextContent('Claude Haiku 5.5')
    window.localStorage.clear()
  })

  it.each([
    { action: 'мышь', answered: true, label: 'Авто', sent: 'auto' },
    { action: 'клавиатура', answered: true, label: 'Авто', sent: 'auto' },
    { action: 'Escape', answered: true, label: 'Claude Haiku 5.5', sent: 'claude-haiku-5-5' },
    { action: 'мышь', answered: false, label: 'Авто', sent: 'auto' },
  ] as const)(
    'до загрузки каталога действие в списке ($action, каталог получен: $answered) задаёт выбор, запрос и следующее обновление',
    async ({ action, answered, label, sent }) => {
      const catalog = contractExamples.ModelCatalog[0]
      let release: (value: typeof catalog) => void = () => {}
      let fail: (reason: unknown) => void = () => {}
      const createRun = vi.fn().mockResolvedValue(testRun('run-choice').run)
      const api = {
        models: vi
          .fn()
          .mockResolvedValueOnce(catalog)
          .mockReturnValueOnce(
            new Promise((resolve, reject) => {
              release = resolve
              fail = reject
            }),
          )
          .mockResolvedValue(catalog),
        me: vi.fn().mockResolvedValue(testState().session),
        conversations: vi.fn().mockResolvedValue({ items: testState().conversations }),
        messages: vi.fn().mockResolvedValue({ items: [], active_run_id: null, runs: [] }),
        run: vi.fn().mockResolvedValue({ ...testRun('run-choice').run, status: 'completed' }),
        createRun,
      } as unknown as ApiClient
      const openEvents = () => ({ addEventListener: () => {}, close: () => {} }) as unknown as EventSource
      const open = async () => {
        const store = createChatStore(initialChatState())
        const controller = createChatController(store, api, openEvents)
        const view = render(<App store={store} controller={controller} />)
        await act(() => controller.start())
        return { view, controller }
      }
      const model = () => screen.getByRole('combobox', { name: 'Модель' })

      const first = await open()
      fireEvent.click(model())
      fireEvent.click(await screen.findByRole('option', { name: 'Claude Haiku 5.5' }))
      await waitFor(() => expect(model()).toHaveTextContent('Claude Haiku 5.5'))
      first.view.unmount()

      const second = await open()
      expect(model()).toHaveTextContent('Авто')
      if (action === 'мышь') {
        fireEvent.click(model())
        fireEvent.click(await screen.findByRole('option', { name: 'Авто' }))
      } else {
        model().focus()
        fireEvent.keyDown(model(), { key: 'Enter' })
        const auto = await screen.findByRole('option', { name: 'Авто' })
        await waitFor(() => expect(auto).toHaveFocus())
        fireEvent.keyDown(auto, { key: action === 'клавиатура' ? 'Enter' : 'Escape' })
      }
      await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
      await act(async () =>
        answered
          ? release(catalog)
          : fail(
              new ApiRequestError(
                { code: 'service_unavailable', message: 'Сервис недоступен.', retryable: true, operation_id: 'op' },
                503,
              ),
            ),
      )
      expect(model()).toHaveTextContent(label)
      await act(() => second.controller.send('Проверка выбора'))
      expect(createRun.mock.calls[0][1].model).toBe(sent)
      second.view.unmount()

      await open()
      expect(model()).toHaveTextContent(label)
      window.localStorage.clear()
    },
  )

  it('до ответа /api/me показывает загрузку, а после 401 — экран входа', async () => {
    let reject: (reason: unknown) => void = () => {}
    const api = {
      models: vi.fn().mockResolvedValue({ items: [] }),
      me: vi.fn().mockReturnValue(new Promise((_, fail) => (reject = fail))),
    } as unknown as ApiClient
    const store = createChatStore(initialChatState())
    const controller = createChatController(store, api)
    render(<App store={store} controller={controller} />)
    const starting = controller.start()

    expect(screen.getByRole('status')).toHaveTextContent('Загрузка…')
    expect(screen.queryByLabelText('Логин')).not.toBeInTheDocument()

    await act(async () => {
      reject(new ApiRequestError({ code: 'unauthorized', message: 'нет', retryable: false, operation_id: 'op' }, 401))
      await starting
    })
    expect(screen.getByLabelText('Логин')).toBeInTheDocument()
    expect(screen.queryByText('Загрузка…')).not.toBeInTheDocument()
  })

  it('после успешного /api/me не показывает экран входа и пустой диалог до загрузки сообщений', async () => {
    const conversation = testState().conversations[0]
    let resolveMessages: (list: unknown) => void = () => {}
    const api = {
      models: vi.fn().mockResolvedValue({ items: [] }),
      me: vi.fn().mockResolvedValue(testState().session),
      conversations: vi.fn().mockResolvedValue({ items: [conversation] }),
      messages: vi.fn().mockReturnValue(new Promise((resolve) => (resolveMessages = resolve))),
    } as unknown as ApiClient
    const store = createChatStore(initialChatState())
    const controller = createChatController(store, api)
    const seen: string[] = []
    const view = render(<App store={store} controller={controller} />)
    const record = () => seen.push(view.container.textContent ?? '')
    const unsubscribe = store.subscribe(record)
    record()

    let starting: Promise<void> = Promise.resolve()
    await act(async () => {
      starting = controller.start()
    })
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Тестовый диалог' })).toBeInTheDocument())
    expect(screen.getByRole('status')).toHaveTextContent('Загрузка сообщений…')
    expect(screen.queryByText('Сообщений пока нет. Напишите первый запрос.')).not.toBeInTheDocument()

    await act(async () => {
      resolveMessages({ items: [], active_run_id: null, runs: [] })
      await starting
    })
    record()
    unsubscribe()
    expect(screen.getByText('Сообщений пока нет. Напишите первый запрос.')).toBeInTheDocument()
    expect(seen.some((text) => text.includes('Вход в vibe-chat'))).toBe(false)
    expect(seen.slice(0, -1).some((text) => text.includes('Сообщений пока нет'))).toBe(false)
  })

  it('при сетевой ошибке /api/me показывает ошибку и повторяет проверку', async () => {
    const me = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiRequestError(
          { code: 'service_unavailable', message: 'Нет соединения с сервером.', retryable: true, operation_id: 'network' },
          0,
        ),
      )
      .mockResolvedValueOnce(testState().session)
    const api = {
      models: vi.fn().mockResolvedValue({ items: [] }),
      me,
      conversations: vi.fn().mockResolvedValue({ items: [] }),
    } as unknown as ApiClient
    const store = createChatStore(initialChatState())
    const controller = createChatController(store, api)
    render(<App store={store} controller={controller} />)
    await act(() => controller.start())

    expect(screen.getByRole('alert')).toHaveTextContent('Нет соединения с сервером.')
    expect(screen.queryByLabelText('Логин')).not.toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Повторить' })))
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Сообщение' })).toBeInTheDocument())
    expect(me).toHaveBeenCalledTimes(2)
  })

  it('при активном задании Enter и кнопка «В очередь» передают сообщение и очищают поле', async () => {
    const send = vi.fn().mockResolvedValue({ sent: true, conversationId: CONVERSATION_ID })
    const other = { ...testState().conversations[0], id: 'other-conversation', title: 'Другой' }
    const state = testState()
    const store = createChatStore({
      ...state,
      conversations: [...state.conversations, other],
      messages: { ...state.messages, [other.id]: [] },
      loaded: { ...state.loaded, [other.id]: true },
    })
    render(<App store={store} controller={fakeController({ send })} />)
    const { run, userMessage } = testRun('run-busy')
    act(() => store.startRun(run, userMessage))

    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(composer, { target: { value: 'Ещё вопрос' } })
    expect(fireEvent.keyDown(composer, { key: 'Enter' })).toBe(false)
    await waitFor(() => expect(send).toHaveBeenCalledWith('Ещё вопрос'))
    expect(composer).toHaveValue('')

    fireEvent.change(composer, { target: { value: 'Третий вопрос' } })
    fireEvent.click(screen.getByRole('button', { name: 'В очередь' }))
    await waitFor(() => expect(send).toHaveBeenCalledWith('Третий вопрос'))
    expect(composer).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Остановить' })).toBeInTheDocument()

    act(() => store.selectConversation(other.id))
    const otherComposer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(otherComposer, { target: { value: 'Вопрос в другом диалоге' } })
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }))
    await waitFor(() => expect(send).toHaveBeenCalledWith('Вопрос в другом диалоге'))
    window.localStorage.clear()
  })

  it('до загрузки истории диалога не отправляет сообщение, а после загрузки с активным заданием ставит его в очередь', async () => {
    const send = vi.fn().mockResolvedValue({ sent: true, conversationId: CONVERSATION_ID })
    const store = createChatStore({ ...testState(), messages: {}, loaded: {} })
    render(<App store={store} controller={fakeController({ send })} />)
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(composer, { target: { value: 'Ранний вопрос' } })
    expect(fireEvent.keyDown(composer, { key: 'Enter' })).toBe(false)
    expect(screen.getByRole('button', { name: 'Отправить' })).toBeDisabled()
    await act(async () => {})
    expect(composer).toHaveValue('Ранний вопрос')
    expect(send).not.toHaveBeenCalled()

    const { run, userMessage } = testRun('run-history')
    act(() =>
      store.loadMessages(CONVERSATION_ID, {
        items: [userMessage],
        active_run_id: run.id,
        runs: [{ ...run, status: 'running' }],
      }),
    )
    expect(fireEvent.keyDown(composer, { key: 'Enter' })).toBe(false)
    await waitFor(() => expect(send).toHaveBeenCalledWith('Ранний вопрос'))
    expect(composer).toHaveValue('')
    window.localStorage.clear()
  })

  it('ошибка отправки из очереди не трогает поле: сообщение остаётся в очереди с тем же ключом до «Продолжить»', async () => {
    const listeners = new Map<string, (event: MessageEvent<string>) => void>()
    const openEvents = () =>
      ({
        addEventListener: (type: string, listener: (event: MessageEvent<string>) => void) => listeners.set(type, listener),
        close: () => {},
      }) as unknown as EventSource
    const { run } = testRun('run-1')
    let rejectQueued: (reason: unknown) => void = () => {}
    const createRun = vi
      .fn()
      .mockResolvedValueOnce(run)
      .mockReturnValueOnce(new Promise((_, fail) => (rejectQueued = fail)))
      .mockResolvedValueOnce(testRun('run-2').run)
    const api = {
      createRun,
      me: vi.fn().mockResolvedValue(testState().session),
      conversations: vi.fn().mockResolvedValue({ items: testState().conversations }),
    } as unknown as ApiClient
    const store = createChatStore(testState())
    render(<App store={store} controller={createChatController(store, api, openEvents)} />)
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    const log = screen.getByRole('log', { name: 'Сообщения диалога' })

    fireEvent.change(composer, { target: { value: 'Первый' } })
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }))
    await waitFor(() => expect(store.getState().runs[run.id]).toBeDefined())
    fireEvent.change(composer, { target: { value: 'Второй' } })
    fireEvent.keyDown(composer, { key: 'Enter' })
    await waitFor(() => expect(store.getState().queue).toHaveLength(1))
    const key = store.getState().queue[0].idempotencyKey
    fireEvent.change(composer, { target: { value: 'Черновик' } })

    await act(async () => {
      listeners.get('completed')?.({ data: JSON.stringify(switchedRunEvents(run.id).at(-1)) } as MessageEvent<string>)
    })
    expect(await within(log).findByText('Второй')).toBeInTheDocument()
    await act(async () => {
      rejectQueued(
        new ApiRequestError(
          { code: 'rate_limited', message: 'Дождитесь завершения текущего ответа.', retryable: true, operation_id: 'op' },
          429,
        ),
      )
    })

    expect(within(log).queryByText('Второй')).not.toBeInTheDocument()
    expect(composer).toHaveValue('Черновик')
    const queue = screen.getByRole('region', { name: 'Очередь сообщений' })
    expect(within(queue).getByText('Второй')).toBeInTheDocument()
    expect(within(queue).getByRole('status')).toHaveTextContent(
      'Очередь приостановлена: Дождитесь завершения текущего ответа.',
    )
    expect(within(queue).getByRole('button', { name: 'Убрать из очереди сообщение 1' })).toBeInTheDocument()
    expect(store.getState().queue[0].idempotencyKey).toBe(key)

    await act(async () => fireEvent.click(within(queue).getByRole('button', { name: 'Продолжить' })))
    await waitFor(() => expect(createRun).toHaveBeenCalledTimes(3))
    expect(createRun.mock.calls[2][1]).toEqual(createRun.mock.calls[1][1])
    expect(createRun.mock.calls[2][1].idempotency_key).toBe(key)
    expect(composer).toHaveValue('Черновик')
    window.localStorage.clear()
  })

  it('при полной очереди кнопка и Enter недоступны, текст остаётся в поле, причина видна', async () => {
    const send = vi.fn()
    const items = Array.from({ length: 5 }, (_, index) => ({
      id: `q${index}`,
      conversationId: CONVERSATION_ID,
      text: `Сообщение ${index + 1}`,
      model: 'auto' as const,
      idempotencyKey: `key-${index}`,
      createdAt: '2026-10-24T05:00:00Z',
    }))
    const store = createChatStore({ ...testState(), queue: items })
    render(<App store={store} controller={fakeController({ send })} />)
    const { run, userMessage } = testRun('run-busy')
    act(() => store.startRun(run, userMessage))
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(composer, { target: { value: 'Шестое' } })
    expect(fireEvent.keyDown(composer, { key: 'Enter' })).toBe(false)
    expect(screen.getByRole('button', { name: 'В очередь' })).toBeDisabled()
    await act(async () => {})
    expect(send).not.toHaveBeenCalled()
    expect(composer).toHaveValue('Шестое')
    expect(screen.getByText(/Очередь заполнена: не больше 5 сообщений/)).toBeInTheDocument()
    window.localStorage.clear()
  })

  it('окно новой версии не открывается, пока очередь не пуста', async () => {
    const item = {
      id: 'q1',
      conversationId: CONVERSATION_ID,
      text: 'В очереди',
      model: 'auto' as const,
      idempotencyKey: 'key-1',
      createdAt: '2026-10-24T05:00:00Z',
    }
    const store = createChatStore({ ...testState(), queue: [item] })
    render(<App store={store} controller={fakeController({ removeQueued: store.removeQueued })} />)
    act(() => store.showUpdate())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByText('Доступна новая версия.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Убрать из очереди сообщение 1' }))
    expect(await screen.findByRole('dialog', { name: 'Доступна новая версия' })).toBeInTheDocument()
  })

  it('при ответе 429 на отправку возвращает текст в поле и черновик и показывает ошибку', async () => {
    const createRun = vi.fn().mockRejectedValue(
      new ApiRequestError(
        { code: 'rate_limited', message: 'Дождитесь завершения текущего ответа.', retryable: true, operation_id: 'op' },
        429,
      ),
    )
    const api = { createRun } as unknown as ApiClient
    const store = createChatStore(testState())
    render(<App store={store} controller={createChatController(store, api)} />)
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(composer, { target: { value: 'Вопрос при чужом задании' } })
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }))

    expect(await screen.findByText('Дождитесь завершения текущего ответа.')).toBeInTheDocument()
    await waitFor(() => expect(composer).toHaveValue('Вопрос при чужом задании'))
    expect(createRun).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(window.localStorage.getItem(draftKey('test-user', CONVERSATION_ID))).toBe('Вопрос при чужом задании'),
    )
    window.localStorage.clear()
  })

  it('при отказе после смены диалога возвращает текст в черновик исходного диалога, не меняя новый ввод', async () => {
    let reject: (reason: unknown) => void = () => {}
    const createRun = vi.fn().mockReturnValue(new Promise((_, fail) => (reject = fail)))
    const other = { ...testState().conversations[0], id: 'other-conversation', title: 'Другой' }
    const state = testState()
    const store = createChatStore({
      ...state,
      conversations: [...state.conversations, other],
      messages: { ...state.messages, [other.id]: [] },
      loaded: { ...state.loaded, [other.id]: true },
    })
    render(<App store={store} controller={createChatController(store, { createRun } as unknown as ApiClient)} />)
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(composer, { target: { value: 'Вопрос первого диалога' } })
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }))
    await waitFor(() => expect(createRun).toHaveBeenCalledTimes(1))

    act(() => store.selectConversation(other.id))
    const otherComposer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(otherComposer, { target: { value: 'Ввод второго диалога' } })
    await act(async () => {
      reject(
        new ApiRequestError(
          { code: 'rate_limited', message: 'Дождитесь завершения текущего ответа.', retryable: true, operation_id: 'op' },
          429,
        ),
      )
    })
    expect(otherComposer).toHaveValue('Ввод второго диалога')
    expect(window.localStorage.getItem(draftKey('test-user', CONVERSATION_ID))).toBe('Вопрос первого диалога')

    act(() => store.selectConversation(CONVERSATION_ID))
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Сообщение' })).toHaveValue('Вопрос первого диалога'),
    )
    expect(screen.getByText('Дождитесь завершения текущего ответа.')).toBeInTheDocument()
    window.localStorage.clear()
  })

  it('при отказе в том же диалоге сохраняет и неотправленный текст, и новый ввод', async () => {
    let reject: (reason: unknown) => void = () => {}
    const createRun = vi.fn().mockReturnValue(new Promise((_, fail) => (reject = fail)))
    const store = createChatStore(testState())
    render(<App store={store} controller={createChatController(store, { createRun } as unknown as ApiClient)} />)
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(composer, { target: { value: 'Первый' } })
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }))
    await waitFor(() => expect(createRun).toHaveBeenCalledTimes(1))
    const log = screen.getByRole('log', { name: 'Сообщения диалога' })
    expect(await within(log).findByText('Первый')).toBeInTheDocument()
    fireEvent.change(composer, { target: { value: 'Второй' } })
    await act(async () => {
      reject(
        new ApiRequestError({ code: 'internal_error', message: 'Ошибка сервера.', retryable: true, operation_id: 'op' }, 500),
      )
    })
    expect(composer).toHaveValue('Первый\nВторой')
    expect(screen.getByText('Ошибка сервера.')).toBeInTheDocument()
    expect(within(log).queryByText('Первый')).not.toBeInTheDocument()
    window.localStorage.clear()
  })

  it('если диалог для первого сообщения не создан, возвращает текст в поле и показывает ошибку', async () => {
    const createConversation = vi.fn().mockRejectedValue(
      new ApiRequestError(
        { code: 'service_unavailable', message: 'Нет соединения с сервером.', retryable: true, operation_id: 'network' },
        0,
      ),
    )
    const store = createChatStore({ ...testState(), conversations: [], activeConversationId: null, messages: {}, loaded: {} })
    render(
      <App store={store} controller={createChatController(store, { createConversation } as unknown as ApiClient)} />,
    )
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    fireEvent.change(composer, { target: { value: 'Первый вопрос' } })
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }))

    expect(await screen.findByText('Нет соединения с сервером.')).toBeInTheDocument()
    await waitFor(() => expect(composer).toHaveValue('Первый вопрос'))
    window.localStorage.clear()
  })

  it('без сеанса показывает вход и ошибку входа', async () => {
    const signIn = vi.fn().mockRejectedValue(
      new ApiRequestError(
        { code: 'invalid_credentials', message: 'Неверный логин или пароль.', retryable: false, operation_id: 'op' },
        401,
      ),
    )
    const store = createChatStore({ ...testState(), session: null })
    render(<App store={store} controller={fakeController({ signIn })} />)
    const { login, password } = contractExamples.SessionRequest[0]
    fireEvent.change(screen.getByLabelText('Логин'), { target: { value: login } })
    fireEvent.change(screen.getByLabelText('Пароль'), { target: { value: password + ' ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Неверный логин или пароль.')
    expect(signIn).toHaveBeenCalledWith({ login, password: password + ' ' })
  })

  it('экран входа не показывает блок «Как работает доступ» и его пояснения', () => {
    const store = createChatStore({ ...testState(), session: null })
    const { container } = render(<App store={store} controller={fakeController()} />)
    expect(screen.getByRole('heading', { name: 'Вход в vibe-chat' })).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Как работает доступ' })).not.toBeInTheDocument()
    expect(container).not.toHaveTextContent('Как работает доступ')
    expect(container).not.toHaveTextContent('При повторном входе вы увидите свои диалоги на любом устройстве.')
    expect(container).not.toHaveTextContent('Сеанс действует семь дней.')
    expect(container).not.toHaveTextContent('Выход завершает сеанс только в этом браузере.')
  })

  const editableFields = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('input, textarea, [contenteditable]'))

  it('в форме входа есть логин и скрытое поле пароля', () => {
    const store = createChatStore({ ...testState(), session: null })
    const { container } = render(<App store={store} controller={fakeController()} />)
    const login = screen.getByLabelText('Логин')
    const password = screen.getByLabelText('Пароль')
    expect(editableFields(container)).toEqual([login, password])
    expect(login).toHaveAttribute('autocomplete', 'username')
    expect(password).toHaveAttribute('autocomplete', 'current-password')
    expect(password).toHaveAttribute('type', 'password')
    expect(screen.getAllByRole('textbox')).toEqual([screen.getByLabelText('Логин')])
  })

  it('в чате поля ввода — только сообщение и название диалога при переименовании', () => {
    const store = createChatStore(testState())
    const { container } = render(<App store={store} controller={fakeController()} />)
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    expect(editableFields(container)).toEqual([composer])
    expect(screen.getAllByRole('textbox')).toEqual([composer])

    fireEvent.click(screen.getByRole('button', { name: 'Переименовать диалог «Тестовый диалог»' }))
    const title = screen.getByRole('textbox', { name: 'Название диалога' })
    expect(editableFields(container)).toHaveLength(2)
    expect(editableFields(container)).toEqual(expect.arrayContaining([composer, title]))
    expect(screen.getAllByRole('textbox')).toHaveLength(2)
  })

  it('на сервер уходит видимый текст поля сообщения без пробелов по краям: при отправке и из очереди', async () => {
    const listeners = new Map<string, (event: MessageEvent<string>) => void>()
    const openEvents = () =>
      ({
        addEventListener: (type: string, listener: (event: MessageEvent<string>) => void) => listeners.set(type, listener),
        close: () => {},
      }) as unknown as EventSource
    const { run } = testRun('run-1')
    const createRun = vi.fn().mockResolvedValueOnce(run).mockResolvedValueOnce(testRun('run-2').run)
    const api = {
      createRun,
      me: vi.fn().mockResolvedValue(testState().session),
      conversations: vi.fn().mockResolvedValue({ items: testState().conversations }),
    } as unknown as ApiClient
    const store = createChatStore(testState())
    render(<App store={store} controller={createChatController(store, api, openEvents)} />)
    const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Сообщение' })

    fireEvent.change(composer, { target: { value: '  Первый  вопрос\n ' } })
    expect(composer).toHaveValue('  Первый  вопрос\n ')
    const firstVisible = composer.value
    fireEvent.click(screen.getByRole('button', { name: 'Отправить' }))
    await waitFor(() => expect(createRun).toHaveBeenCalledTimes(1))
    expect(createRun.mock.calls[0][0]).toBe(CONVERSATION_ID)
    expect(createRun.mock.calls[0][1].text).toBe(firstVisible.trim())

    await waitFor(() => expect(screen.getByRole('button', { name: 'В очередь' })).toBeInTheDocument())
    fireEvent.change(composer, { target: { value: '\t Второй, из очереди  ' } })
    expect(composer).toHaveValue('\t Второй, из очереди  ')
    const secondVisible = composer.value
    fireEvent.click(screen.getByRole('button', { name: 'В очередь' }))
    await waitFor(() => expect(store.getState().queue).toHaveLength(1))
    expect(createRun).toHaveBeenCalledTimes(1)

    await act(async () => {
      listeners.get('completed')?.({ data: JSON.stringify(switchedRunEvents(run.id).at(-1)) } as MessageEvent<string>)
    })
    await waitFor(() => expect(createRun).toHaveBeenCalledTimes(2))
    expect(createRun.mock.calls[1][0]).toBe(CONVERSATION_ID)
    expect(createRun.mock.calls[1][1].text).toBe(secondVisible.trim())
    window.localStorage.clear()
  })
})

describe('App: панель диалогов на мобильной ширине', () => {
  const OTHER_ID = 'other-conversation'

  function renderWithTwoConversations(overrides: Partial<ChatController> = {}) {
    const base = testState()
    const store = createChatStore({
      ...base,
      conversations: [
        ...base.conversations,
        { ...base.conversations[0], id: OTHER_ID, title: 'Второй диалог' },
      ],
    })
    render(<App store={store} controller={fakeController(overrides)} />)
  }

  async function openPanel() {
    const trigger = screen.getByRole('button', { name: 'Открыть список диалогов' })
    trigger.focus()
    fireEvent.click(trigger)
    const panel = await screen.findByRole('dialog', { name: 'Диалоги' })
    return { trigger, panel }
  }

  it('закрыта по умолчанию: в документе один список диалогов', () => {
    renderWithTwoConversations()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getAllByRole('navigation', { name: 'Диалоги' })).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Открыть список диалогов' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('открывается кнопкой меню, переносит фокус внутрь и закрывается при выборе диалога', async () => {
    const selectConversation = vi.fn()
    renderWithTwoConversations({ selectConversation })
    const { trigger, panel } = await openPanel()

    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await waitFor(() => expect(panel).toContainElement(document.activeElement as HTMLElement))
    expect(within(panel).getByRole('navigation', { name: 'Диалоги' })).toBeInTheDocument()

    fireEvent.click(within(panel).getByRole('button', { name: 'Второй диалог' }))
    expect(selectConversation).toHaveBeenCalledWith(OTHER_ID)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
  })

  it('закрывается после создания нового диалога', async () => {
    const createConversation = vi.fn()
    renderWithTwoConversations({ createConversation })
    const { panel } = await openPanel()

    fireEvent.click(within(panel).getByRole('button', { name: 'Новый диалог' }))
    expect(createConversation).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('не закрывается при переименовании диалога', async () => {
    const renameConversation = vi.fn()
    renderWithTwoConversations({ renameConversation })
    const { panel } = await openPanel()

    fireEvent.click(within(panel).getByRole('button', { name: 'Переименовать диалог «Второй диалог»' }))
    const input = within(panel).getByRole('textbox', { name: 'Название диалога' })
    fireEvent.change(input, { target: { value: 'Новое название' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameConversation).toHaveBeenCalledWith(OTHER_ID, 'Новое название')
    expect(screen.getByRole('dialog', { name: 'Диалоги' })).toBe(panel)
  })

  it.each([
    ['по Escape', (panel: HTMLElement) => fireEvent.keyDown(panel, { key: 'Escape' })],
    [
      'кнопкой закрытия',
      (panel: HTMLElement) => fireEvent.click(within(panel).getByRole('button', { name: 'Закрыть список диалогов' })),
    ],
    [
      'по нажатию на оверлей',
      async () => {
        const overlay = document.querySelector('[data-slot="dialog-overlay"]')
        if (!overlay) throw new Error('оверлей не найден')
        await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
        fireEvent.pointerDown(overlay)
        fireEvent.click(overlay)
      },
    ],
  ])('закрывается %s и возвращает фокус на кнопку меню', async (_, close) => {
    renderWithTwoConversations()
    const { trigger, panel } = await openPanel()

    await close(panel)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
  })

  it('закрывается, когда окно становится шире 768 px', async () => {
    const listeners = new Set<() => void>()
    const desktop = {
      matches: false,
      media: '(min-width: 768px)',
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    }
    vi.stubGlobal('matchMedia', (media: string) => (media === desktop.media ? desktop : { ...desktop, media }))
    try {
      renderWithTwoConversations()
      await openPanel()
      expect(listeners.size).toBe(1)

      act(() => {
        desktop.matches = true
        listeners.forEach((listener) => listener())
      })
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
