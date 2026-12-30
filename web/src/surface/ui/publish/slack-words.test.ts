import { Refused } from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import { momentOf, refusedToken, whyNotMade, wrongToken } from './slack-words'

describe('why a pasted token made no app', () => {
  it('is said on the field only when another token helps', () => {
    const failed = (code: 'token_expired' | 'app_limit_reached') =>
      refusedToken({ state: 'failed', failure: { code, message: 'Why.' } })
    expect(failed('token_expired')).toEqual({ onToken: true, message: 'Why.' })
    expect(failed('app_limit_reached')?.onToken).toBe(false)
  })

  it('is nothing beside an app that waits for Allow', () => {
    expect(
      refusedToken({
        state: 'awaiting_consent',
        failure: { code: 'not_allowed', message: 'Why.' },
      }),
    ).toBeNull()
  })

  it('is the platform’s own sentence where it refused to ask Slack', () => {
    const message = 'Connect your organization’s Slack first.'
    expect(
      whyNotMade(
        new Refused('refused', 'slack_not_connected', {
          code: 'refused',
          reason: 'slack_not_connected',
          message,
        }),
      ),
    ).toEqual({ onToken: false, message })
  })
})

describe('a token as it is typed', () => {
  it('is not faulted while it may still become an access token', () => {
    for (const typed of [
      '',
      'xo',
      'xoxe',
      'xoxe.',
      'xoxe.xoxp-1-Ab_c',
      ' xoxe.xoxb-1 ',
    ])
      expect(wrongToken(typed)).toBeNull()
  })

  it('is told apart from the refresh token beside it', () => {
    expect(wrongToken('xoxe-1-abc')).toContain('refresh token')
    expect(wrongToken('xoxb-1-abc')).not.toContain('refresh token')
    expect(wrongToken('xoxe.xoxp-1 abc')).toBeTruthy()
  })
})

describe('where the dialog opens', () => {
  it('asks for another click, not another token, where the app is still made', () => {
    const failure = { code: 'removed_from_slack', message: 'Why.' } as const
    expect(momentOf({ state: 'failed', failure })).toBe('paste')
    expect(
      momentOf({ state: 'failed', failure, installUrl: 'https://slack.com' }),
    ).toBe('allow')
  })
})
