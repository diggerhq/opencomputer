import type { BotSlack } from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import { audienceLine, slackLine, slackWaits } from './bot-words'
import type { People } from './people'

const people = {
  org: 'Acme',
  members: [{ id: 'dana', name: 'Dana Okafor' }],
} as People

describe('who can talk to a bot', () => {
  it('is everyone where no one is named', () => {
    expect(audienceLine(null, people)).toBe(audienceLine('org', people))
    expect(audienceLine({ people: [] }, people)).not.toBe(
      audienceLine('org', people),
    )
  })

  it('never shows an id, of one who left or while the names are not read', () => {
    const audience = { people: ['dana', 'usr_gone'] }
    expect(audienceLine(audience, people)).not.toContain('usr_gone')
    expect(audienceLine(audience, null)).not.toContain('usr_gone')
  })
})

describe('the one step of a bot’s Slack app', () => {
  const team = { id: 'T1', name: 'Acme' }
  const installUrl = 'https://slack'
  const app = { id: 'A1', name: 'Releases', url: 'https://slack' }
  const removed = { code: 'removed_from_slack', message: 'Why.' } as const
  const limit = { code: 'app_limit_reached', message: 'Why.' } as const
  const line = (slack: BotSlack, open = true) =>
    slackLine(slack, { org: 'Acme', open })

  it.each<[string, BotSlack, string | null]>([
    ['no workspace', { state: 'none' }, 'connect'],
    ['never added', { state: 'none', team }, 'add'],
    ['being made', { state: 'creating', team }, null],
    ['to be allowed', { state: 'awaiting_consent', team, installUrl }, 'allow'],
    [
      'with an admin',
      { state: 'awaiting_approval', team, installUrl },
      'check',
    ],
    ['never answered', { state: 'unknown', team }, 'reread'],
    ['active', { state: 'active', team, app }, 'open'],
    ['failed, no workspace', { state: 'failed', failure: limit }, 'connect'],
    ['failed', { state: 'failed', team, failure: limit, installUrl }, 'again'],
    [
      'taken out, with a link',
      { state: 'failed', team, failure: removed, installUrl },
      'readd',
    ],
    [
      'taken out, without',
      { state: 'failed', team, failure: removed },
      'again',
    ],
  ])('%s', (_, slack, step) => {
    expect(line(slack).step).toBe(step)
  })

  it('is none once the bot is done', () => {
    const slack: BotSlack = { state: 'active', team, app }
    expect(line(slack, false).step).toBeNull()
    // Nor does it read as one that still answers.
    expect(line(slack, false).value).not.toBe(line(slack).value)
  })

  it('comes with why the last try failed', () => {
    for (const state of ['failed', 'awaiting_consent'] as const)
      expect(line({ state, team, failure: limit }).why).toBe('Why.')
  })

  it('wants its owner when it is a step from done, or failed', () => {
    const waits = (state: BotSlack['state']) => slackWaits({ state })
    expect(
      (
        ['awaiting_consent', 'awaiting_approval', 'unknown', 'failed'] as const
      ).every(waits),
    ).toBe(true)
    expect((['none', 'creating', 'active'] as const).some(waits)).toBe(false)
  })
})
