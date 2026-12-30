import type { BotSlack } from '@opencomputer/sdk/computer'
import { describe, expect, it } from 'vitest'
import { audienceLine, slackLine, slackWaits } from './bot-words'
import type { People } from './people'

const people = {
  org: 'Acme',
  members: [
    { id: 'dana', name: 'Dana Okafor' },
    { id: 'priya', name: 'Priya Nair' },
    { id: 'tom', name: 'Tom Reyes' },
  ],
} as People
const to = (...ids: string[]) => audienceLine({ people: ids }, people)

describe('who can talk to a bot', () => {
  it('names a few and counts many', () => {
    expect(audienceLine('org', people)).toBe('Everyone at Acme')
    expect(to('dana')).toBe('Dana Okafor')
    expect(to('dana', 'priya', 'tom')).toBe('Dana, Priya and Tom')
    expect(to('dana', 'priya', 'tom', 'x')).toBe('Dana, Priya and 2 more')
  })

  it('says that nobody is named yet', () => {
    expect(to()).toBe('No one else yet')
  })

  it('says that one left, and never by an id', () => {
    expect(to('x')).toBe('Someone who left')
    expect(to('dana', 'x')).toBe('Dana and someone who left')
    expect(to('x', 'y')).toBe('2 people who left')
  })

  it('counts while the names are not read', () => {
    expect(audienceLine({ people: ['dana', 'priya'] }, null)).toBe('2 people')
    expect(audienceLine('org', null)).toBe('Everyone')
    expect(audienceLine('org', null, 'Acme')).toBe('Everyone at Acme')
  })
})

describe('a bot’s Slack app', () => {
  const team = { id: 'T1', name: 'Acme' }
  const failure = { code: 'removed_from_slack', message: 'Why.' } as const
  const step = (slack: BotSlack, open = true) =>
    slackLine(slack, { org: 'Acme', open }).step

  it('needs a workspace before it can be added', () => {
    expect(step({ state: 'none' })).toBe('connect')
    expect(step({ state: 'none', team })).toBe('add')
  })

  it('that was taken out goes back by its own link, and else starts again', () => {
    expect(
      step({ state: 'failed', team, failure, installUrl: 'https://slack' }),
    ).toBe('readd')
    expect(step({ state: 'failed', team, failure })).toBe('again')
  })

  it('says why it failed, in the platform’s words', () => {
    expect(
      slackLine(
        { state: 'failed', team, failure },
        { org: 'Acme', open: true },
      ),
    ).toMatchObject({
      value: 'No longer in Slack',
      why: 'Why.',
    })
  })

  it('opens nothing once the bot is done', () => {
    const slack: BotSlack = {
      state: 'active',
      team,
      app: { id: 'A1', name: 'Releases', url: 'https://slack' },
    }
    expect(step(slack)).toBe('open')
    expect(step(slack, false)).toBeNull()
  })

  it('wants its owner only when it is a step from done, or failed', () => {
    const waits = (
      [
        'none',
        'creating',
        'awaiting_consent',
        'awaiting_approval',
        'unknown',
        'active',
        'failed',
      ] as const
    ).filter((state) => slackWaits({ state }))
    expect(waits).toEqual([
      'awaiting_consent',
      'awaiting_approval',
      'unknown',
      'failed',
    ])
  })
})
