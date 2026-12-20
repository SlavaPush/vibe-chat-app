import { afterEach, describe, expect, it, vi } from 'vitest'
import { testState } from '@/test/fixtures'
import type { QueuedMessage } from './conversations'
import { modelKey, queueKey, readModel, readQueue, writeModel, writeQueue } from './queueStorage'

const origin = { expires_at: testState().session!.expires_at, loginId: 'login-1' }
const empty = { expires_at: null, loginId: '' }

const item: QueuedMessage = {
  id: 'q1',
  conversationId: 'c1',
  text: 'Вопрос',
  model: 'auto',
  idempotencyKey: 'key-1',
  createdAt: '2026-10-24T05:00:00Z',
}

describe('queueStorage', () => {
  afterEach(() => vi.restoreAllMocks())

  it('записывает и читает элементы, паузу и отслеживаемое задание отдельно для каждого пользователя', () => {
    const pause = {
      reason: 'request_failed' as const,
      error: { code: 'rate_limited' as const, message: 'Подождите', retryable: true, operation_id: 'op' },
    }
    writeQueue('u1', { ...origin, items: [item], pause, trackedRunId: 'run-1' })
    expect(readQueue('u1')).toEqual({ ...origin, items: [item], pause, trackedRunId: 'run-1' })
    expect(readQueue('u2')).toEqual({ ...empty, items: [], pause: null, trackedRunId: null })
  })

  it('удаляет запись, когда очередь пуста и нет отслеживаемого задания', () => {
    writeQueue('u1', { ...origin, items: [item], pause: null, trackedRunId: null })
    writeQueue('u1', { ...empty, items: [], pause: null, trackedRunId: null })
    expect(window.sessionStorage.getItem(queueKey('u1'))).toBeNull()
  })

  it('отбрасывает невалидные данные', () => {
    window.sessionStorage.setItem(queueKey('u1'), '{не json')
    expect(readQueue('u1').items).toEqual([])
    window.sessionStorage.setItem(
      queueKey('u1'),
      JSON.stringify({ items: [item, { id: 'q2', text: 5 }, null], pause: { reason: 'unknown' }, trackedRunId: 7 }),
    )
    expect(readQueue('u1')).toEqual({ ...empty, items: [item], pause: null, trackedRunId: null })
  })

  it('не падает, если sessionStorage недоступен', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(() => writeQueue('u1', { ...origin, items: [item], pause: null, trackedRunId: null })).not.toThrow()
    expect(readQueue('u1')).toEqual({ ...empty, items: [], pause: null, trackedRunId: null })
  })
})

describe('сохранённый выбор модели', () => {
  afterEach(() => vi.restoreAllMocks())

  it('читается только для того же пользователя и сеанса, «Авто» удаляет запись', () => {
    writeModel('u1', 'claude-haiku-5-5', origin)
    expect(readModel('u1', origin)).toBe('claude-haiku-5-5')
    expect(readModel('u2', origin)).toBe('')
    expect(readModel('u1', { ...origin, expires_at: '2026-10-31T18:00:00Z' })).toBe('')
    expect(readModel('u1', { ...origin, loginId: 'login-2' })).toBe('')

    writeModel('u1', 'auto', origin)
    expect(window.sessionStorage.getItem(modelKey('u1'))).toBeNull()
    expect(readModel('u1', origin)).toBe('')
  })

  it('отбрасывает повреждённую запись', () => {
    for (const raw of ['{не json', 'null', '"claude-haiku-5-5"', JSON.stringify({ ...origin, model: 5 })]) {
      window.sessionStorage.setItem(modelKey('u1'), raw)
      expect(readModel('u1', origin)).toBe('')
    }
  })

  it('не падает, если sessionStorage недоступен', () => {
    for (const method of ['getItem', 'setItem', 'removeItem'] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error('denied')
      })
    }
    expect(() => writeModel('u1', 'claude-haiku-5-5', origin)).not.toThrow()
    expect(() => writeModel('u1', 'auto', origin)).not.toThrow()
    expect(readModel('u1', origin)).toBe('')
  })
})
