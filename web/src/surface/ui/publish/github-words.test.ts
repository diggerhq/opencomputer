import {
  Refused,
  type BotGitHub,
  type BotGitHubFailure,
} from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import { githubLine, githubWaits, whyBack, whyNotStarted } from './github-words'

const account = { id: 1, login: 'acme' }
const app = {
  id: 2,
  slug: 'acme-releases',
  name: 'acme-releases',
  settingsUrl: 'u',
}
const its = { id: 'gha_1', since: '2026-12-30T00:00:00.000Z', account }
const failed = (code: BotGitHubFailure['code']) =>
  ({ ...its, state: 'failed', failure: { code, message: 'Why.' } }) as const

describe('the one step of a bot’s name on GitHub', () => {
  it.each<[BotGitHub, string, boolean]>([
    [{ state: 'none' }, 'name', false],
    [{ ...its, state: 'awaiting_creation' }, 'create', true],
    [{ ...its, state: 'awaiting_install', app }, 'install', true],
    [{ ...its, state: 'active', app }, 'remove', false],
    [{ ...its, state: 'suspended', app }, 'open', true],
    [failed('expired'), 'again', true],
    [failed('other_account'), 'again', true],
    [failed('not_as_asked'), 'again', true],
    [failed('no_webhook_secret'), 'again', true],
    // The platform starts no other beside one that was installed.
    [failed('removed_on_github'), 'remove', true],
    [failed('key_rejected'), 'remove', true],
  ])('%j', (github, step, waits) => {
    expect(githubLine(github).step).toBe(step)
    expect(githubWaits(github)).toBe(waits)
  })

  it('says why the last try failed in the platform’s words', () => {
    expect(githubLine(failed('expired')).why).toBe('Why.')
  })
})

describe('the way back from GitHub', () => {
  const back = { from: 'github', reason: 'not_installed' } as const
  it('is explained while the step is still to do, and not after', () => {
    expect(
      whyBack(back, { ...its, state: 'awaiting_install', app }),
    ).toBeTruthy()
    expect(whyBack(back, { ...its, state: 'active', app })).toBeUndefined()
    expect(whyBack(back, failed('expired'))).toBeUndefined()
  })
  it('is not Slack’s', () => {
    const slack = { from: 'slack', reason: 'invalid_state' } as const
    expect(
      whyBack(slack, { ...its, state: 'awaiting_install', app }),
    ).toBeUndefined()
  })
})

describe('a start that is refused', () => {
  const no = (reason: string, more: object = {}) =>
    whyNotStarted(new Refused('refused', reason, { message: 'Why.', ...more }))
  it('asks which account only where there are several', () => {
    expect(no('account_ambiguous', { accounts: [account] }).accounts).toEqual([
      account,
    ])
    expect(no('exists').accounts).toBeNull()
  })
  it('sends to connecting GitHub where that is what is missing', () => {
    expect(no('github_not_connected').connect).toBe(true)
    expect(no('github_reconnect').connect).toBe(true)
    expect(no('exists')).toMatchObject({ connect: false, message: 'Why.' })
  })
})
