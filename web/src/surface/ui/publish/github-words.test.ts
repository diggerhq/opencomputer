import { Refused, type BotGitHub } from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import { githubLine, githubWaits, whyBack, whyNotStarted } from './github-words'

const account = { id: 1, login: 'acme' }
const app = { id: 2, slug: 'acme-releases', name: 'acme-releases', url: 'u' }
const failed = (code: NonNullable<BotGitHub['failure']>['code']) =>
  ({ state: 'failed', account, failure: { code, message: 'Why.' } }) as const

describe('the one step of a bot’s name on GitHub', () => {
  it.each<[BotGitHub, string, boolean]>([
    [{ state: 'none' }, 'name', false],
    [{ state: 'awaiting_creation', account }, 'create', true],
    [{ state: 'awaiting_install', account, app }, 'install', true],
    [{ state: 'active', account, app }, 'remove', false],
    [{ state: 'suspended', account, app }, 'open', true],
    [failed('expired'), 'again', true],
    [failed('other_account'), 'again', true],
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
    expect(whyBack(back, { state: 'awaiting_install', account })).toBeTruthy()
    expect(whyBack(back, { state: 'active', account })).toBeUndefined()
    expect(whyBack(back, failed('expired'))).toBeUndefined()
  })
  it('is not Slack’s', () => {
    const slack = { from: 'slack', reason: 'invalid_state' } as const
    expect(whyBack(slack, { state: 'awaiting_install' })).toBeUndefined()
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
