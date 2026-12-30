import { Refused } from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import { refusedToken, whyNotMade } from './slack-words'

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
