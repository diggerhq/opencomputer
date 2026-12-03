import { describe, expect, it } from 'vitest'
import { noticeText } from './failure-text'

describe('noticeText', () => {
  it('uses the API message when there is one', () => {
    expect(
      noticeText(
        'model_refused',
        'This organization has no Claude or ChatGPT plan connected, and OpenComputer’s models need a paid plan.',
      ),
    ).toMatch(/no Claude or ChatGPT plan connected/)
  })

  it('maps a known code when the API sent only the code', () => {
    expect(noticeText('model_refused')).toBe(
      'This organization has no Claude or ChatGPT plan connected.',
    )
    expect(noticeText('model_refused', 'model_refused')).toBe(
      'This organization has no Claude or ChatGPT plan connected.',
    )
    expect(noticeText('computer_unavailable')).toBe(
      'Your computer is not reachable right now.',
    )
  })

  it('does not show an unknown code', () => {
    expect(noticeText('something_new')).toBe('Your message was not sent.')
  })
})
