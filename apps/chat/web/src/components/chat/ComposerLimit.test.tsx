import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { createChatStore } from '@/store/conversations'
import { testState } from '@/test/fixtures'
import { ChatThread } from './ChatThread'

describe('ChatThread: лимит длины сообщения', () => {
  afterEach(() => window.localStorage.clear())

  it('поле принимает 4500 символов, ограничивает ввод этим числом и показывает его в счётчике', () => {
    render(
      <ChatThread
        store={createChatStore(testState())}
        actions={{ send: () => {}, cancel: () => {} }}
        loadAssetUrl={() => new Promise(() => {})}
      />,
    )
    const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Сообщение' })
    expect(composer).toHaveAttribute('maxlength', '4500')

    fireEvent.change(composer, { target: { value: 'а'.repeat(4500) } })
    expect(composer.value).toHaveLength(4500)
    expect(screen.getByTestId('composer-counter')).toHaveTextContent('4500 / 4500')
  })
})
