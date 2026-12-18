import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { createChatController } from '@/store/chatController'
import { createChatStore } from '@/store/conversations'
import { LOGIN_KEY, readQueue } from '@/store/queueStorage'
import { switchedRunEvents, testRun, testState } from '@/test/fixtures'
import App from './App'

describe('основной сценарий с клавиатуры', () => {
  it('после входа в соседней вкладке объясняет паузу при фокусе и позволяет убрать или отправить сообщение', async () => {
    const state = testState()
    const store = createChatStore(state)
    const createRun = vi.fn().mockResolvedValue(testRun('run-resumed').run)
    const api = {
      models: vi.fn().mockResolvedValue({ items: state.models }),
      me: vi.fn().mockResolvedValue(state.session),
      conversations: vi.fn().mockResolvedValue({ items: state.conversations }),
      messages: vi.fn().mockResolvedValue({ items: [], active_run_id: null, runs: [] }),
      createRun,
    } as unknown as ApiClient
    const controller = createChatController(store, api, () => new EventTarget() as EventSource)
    const { run, userMessage } = testRun('run-first')
    store.startRun(run, userMessage)
    await controller.send('Убрать')
    await controller.send('Продолжить отправку')
    render(<App store={store} controller={controller} />)

    window.localStorage.setItem(LOGIN_KEY, crypto.randomUUID())
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: LOGIN_KEY }))
    })
    const region = within(screen.getByRole('region', { name: 'Очередь сообщений' }))
    const status = region.getByRole('status')
    expect(status).toHaveTextContent('Очередь приостановлена: сеанс изменился')
    const resume = region.getByRole('button', { name: 'Продолжить' })
    const remove = region.getByRole('button', { name: 'Убрать из очереди сообщение 1' })
    for (const button of [resume, remove]) {
      expect(button).toBeInstanceOf(HTMLButtonElement)
      expect(button.tabIndex).toBe(0)
      button.focus()
      expect(button).toHaveFocus()
    }
    fireEvent.click(remove, { detail: 0 })
    expect(region.getAllByRole('listitem')).toHaveLength(1)
    expect(createRun).not.toHaveBeenCalled()
    resume.focus()
    expect(resume).toHaveAccessibleDescription(status.textContent!)
    await act(async () => fireEvent.click(resume, { detail: 0 }))
    expect(createRun).toHaveBeenCalledTimes(1)
    expect(createRun.mock.calls[0][1].text).toBe('Продолжить отправку')
    expect(readQueue(state.session!.user_id).loginId).toBe(window.localStorage.getItem(LOGIN_KEY))
    window.localStorage.clear()
  })

  it('переход к полю, Shift+Enter не отправляет, Enter отправляет многострочный текст и показывает ответ', async () => {
    const listeners = new Map<string, (event: MessageEvent<string>) => void>()
    const openEvents = () =>
      ({
        addEventListener: (type: string, listener: (event: MessageEvent<string>) => void) => listeners.set(type, listener),
        close: () => {},
      }) as unknown as EventSource
    const { run } = testRun('run-keyboard')
    const createRun = vi.fn().mockResolvedValue(run)
    const api = {
      createRun,
      conversations: vi.fn().mockResolvedValue({ items: testState().conversations }),
    } as unknown as ApiClient
    const store = createChatStore(testState())
    render(<App store={store} controller={createChatController(store, api, openEvents)} />)

    const link = screen.getByRole('link', { name: 'Перейти к полю сообщения' })
    link.focus()
    fireEvent.click(link)
    const composer = screen.getByRole('textbox', { name: 'Сообщение' })
    expect(composer).toHaveFocus()

    const text = 'Первая строка\nВторая строка'
    fireEvent.change(composer, { target: { value: text } })
    expect(fireEvent.keyDown(composer, { key: 'Enter', shiftKey: true })).toBe(true)
    await act(async () => {})
    expect(createRun).not.toHaveBeenCalled()
    expect(composer).toHaveValue(text)

    expect(fireEvent.keyDown(composer, { key: 'Enter' })).toBe(false)
    await waitFor(() => expect(createRun).toHaveBeenCalledTimes(1))
    expect(createRun.mock.calls[0][1].text).toBe(text)
    expect(composer).toHaveValue('')

    await act(async () => {
      listeners.get('completed')?.({ data: JSON.stringify(switchedRunEvents(run.id).at(-1)) } as MessageEvent<string>)
    })
    const log = screen.getByRole('log', { name: 'Сообщения диалога' })
    expect(await within(log).findByText('Потоки разделяют память.')).toBeInTheDocument()
    expect(createRun).toHaveBeenCalledTimes(1)
    window.localStorage.clear()
  })
})
