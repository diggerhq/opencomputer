import { Refused, type BotSlack } from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import {
  mayContinue,
  momentOf,
  refusedToken,
  saidOfToken,
  whyNotMade,
  wrongToken,
} from './slack-words'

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

describe('Continue', () => {
  const typed = { token: 'xoxe.xoxp-1-abc', making: false, notMade: null }
  const no = (onToken: boolean) => ({ onToken, message: 'Why.' })

  it('takes an access token', () => {
    expect(mayContinue(typed)).toBe(true)
  })

  it('takes nothing else, and nothing while one is being used', () => {
    expect(mayContinue({ ...typed, token: ' ' })).toBe(false)
    expect(mayContinue({ ...typed, token: 'xoxe-1-abc' })).toBe(false)
    expect(mayContinue({ ...typed, making: true })).toBe(false)
  })

  it('takes the same token again only where the token was not what Slack refused', () => {
    expect(mayContinue({ ...typed, notMade: no(true) })).toBe(false)
    expect(mayContinue({ ...typed, notMade: no(false) })).toBe(true)
  })
})

describe('what is said under the token', () => {
  const slack: BotSlack = {
    state: 'failed',
    failure: { code: 'token_expired', message: 'Expired.' },
  }

  it('is why the last try failed, until something is typed', () => {
    expect(saidOfToken({ token: '', notMade: null, slack })?.message).toBe(
      'Expired.',
    )
    expect(saidOfToken({ token: 'xoxe.', notMade: null, slack })).toBeNull()
  })

  it('is what is wrong with the token before anything else', () => {
    const notMade = { onToken: false, message: 'Why.' }
    expect(saidOfToken({ token: 'xoxe-1', notMade, slack })?.message).toContain(
      'refresh token',
    )
    expect(saidOfToken({ token: 'xoxe.xoxp-1', notMade, slack })).toBe(notMade)
  })
})

describe('where the dialog opens', () => {
  it.each([
    [null, 'paste'],
    ['none', 'paste'],
    ['creating', 'making'],
    ['awaiting_consent', 'allow'],
    ['awaiting_approval', 'approval'],
    ['unknown', 'unknown'],
    ['active', 'done'],
  ] as const)('%s: %s', (state, moment) => {
    expect(momentOf(state && { state })).toBe(moment)
  })

  it('asks for another click, not another token, where the app is still made', () => {
    const failure = { code: 'removed_from_slack', message: 'Why.' } as const
    expect(momentOf({ state: 'failed', failure })).toBe('paste')
    expect(
      momentOf({ state: 'failed', failure, installUrl: 'https://slack.com' }),
    ).toBe('allow')
  })
})
