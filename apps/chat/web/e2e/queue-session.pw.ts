import { expect, test } from '@playwright/test'
import { queueKey } from '../src/store/queueStorage'
import { fixtures, mockApi } from './factory/support/mock-api'

test('после смены сеанса очередь ждёт команды с клавиатуры', async ({ page }) => {
  const sent: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/runs')) sent.push(request.postDataJSON().text)
  })
  await mockApi(page)
  const items = ['Удалить', 'Отправить вторым'].map((text) => ({
    id: crypto.randomUUID(),
    conversationId: fixtures.conversation.id,
    text,
    model: 'auto',
    idempotencyKey: crypto.randomUUID(),
    createdAt: fixtures.conversation.created_at,
  }))
  await page.addInitScript(
    ({ key, queue }) => sessionStorage.setItem(key, JSON.stringify(queue)),
    { key: queueKey(fixtures.session.user_id), queue: { items, expires_at: '2026-12-26T10:00:00Z' } },
  )
  await page.goto('/')

  const queue = page.getByRole('region', { name: 'Очередь сообщений' })
  const resume = queue.getByRole('button', { name: 'Продолжить' })
  const log = page.getByRole('log')
  await expect(queue.getByRole('status')).toContainText('сеанс изменился')
  await log.focus()
  await page.keyboard.press('Tab')
  await expect(resume).toBeFocused()
  await expect(resume).toHaveAccessibleDescription(/Очередь приостановлена: сеанс изменился/)
  await page.keyboard.press('Tab')
  await expect(queue.getByRole('button', { name: 'Убрать из очереди сообщение 1' })).toBeFocused()
  await page.keyboard.press('Space')
  await expect(queue.getByRole('listitem')).toHaveCount(1)
  expect(sent).toEqual([])

  await log.focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(log.getByText(fixtures.reply)).toBeVisible()
  await expect(queue).toHaveCount(0)
  expect(sent).toEqual([items[1].text])
})
