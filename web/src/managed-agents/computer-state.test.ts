import { describe, expect, it } from 'vitest'
import {
  computerSessionsSchema,
  computerStatusSchema,
  computerSlackInstallSchema,
  type Computer,
  type ComputerAgent,
  type ComputerSession,
  type ComputerStatus,
} from './computer-api'
import {
  FAST_POLL_MS,
  LIVE_SESSION_POLL_MS,
  SESSION_POLL_MS,
  SLOW_POLL_MS,
  agentSummary,
  computerPollInterval,
  computerPresentation,
  firstTaskLead,
  linkedSlackUserLine,
  exampleAsks,
  SETUP_STEPS,
  setupItemState,
  setupStep,
  slackLinks,
  relativeTime,
  sessionPollInterval,
  alreadyLinkedCopy,
  firstSession,
  firstTaskCopy,
  bootProgress,
  elapsedClock,
  slackReturnFromSearch,
  splitSessions,
} from './computer-state'

const computer: Computer = {
  state: 'ready',
  connected: true,
  vcpus: 2,
  memoryGiB: 8,
  diskGiB: 128,
  lastError: null,
  createdAt: '2026-10-11T10:00:00.000Z',
  updatedAt: '2026-10-11T10:05:00.000Z',
}

function status(overrides: Partial<ComputerStatus> = {}): ComputerStatus {
  return {
    computer,
    slack: { installed: false },
    github: { connected: false, installations: [] },
    plan: 'free',
    ...overrides,
  }
}

const FORBIDDEN = /azure|aws|gcp|cloud|region|instance|vm\b|host/i

describe('computer contract schemas', () => {
  it('parses the GET /computer body, with and without a computer', () => {
    expect(
      computerStatusSchema.parse({
        computer,
        slack: { installed: true, teamId: 'T1', teamName: 'Acme' },
        github: {
          connected: true,
          installations: [{ id: '42', accountLogin: 'acme' }],
        },
        plan: 'paid',
      }),
    ).toMatchObject({ slack: { teamName: 'Acme' }, plan: 'paid' })
    expect(
      computerStatusSchema.parse({
        computer: null,
        slack: { installed: false },
        github: { connected: false, installations: [] },
        plan: 'free',
      }).computer,
    ).toBeNull()
  })

  it('rejects states and plans outside the contract', () => {
    expect(
      computerStatusSchema.safeParse(
        status({ computer: { ...computer, state: 'sleeping' as never } }),
      ).success,
    ).toBe(false)
    expect(
      computerStatusSchema.safeParse({ ...status(), plan: 'enterprise' })
        .success,
    ).toBe(false)
  })

  it('parses sessions and the Slack install URL', () => {
    expect(
      computerSessionsSchema.parse({
        sessions: [
          {
            key: 'C1:1.2',
            title: 'Fix it',
            channelId: 'C1',
            threadTs: '1.2',
            ownerSlackUserId: null,
            status: 'idle',
            updatedAt: '2026-10-11T10:05:00.000Z',
            slackUrl: null,
          },
        ],
      }).sessions,
    ).toHaveLength(1)
    expect(
      computerSlackInstallSchema.safeParse({ url: 'not a url' }).success,
    ).toBe(false)
  })
})

describe('the setup paywall (169)', () => {
  const github = {
    connected: true,
    installations: [{ id: '1', accountLogin: 'acme' }],
  }
  const fresh: ComputerAgent = {
    choice: null,
    linked: false,
    subscription: null,
    managedModel: 'Claude Opus 5.5',
  }
  const connected: ComputerAgent = {
    ...fresh,
    choice: 'claude',
    subscription: {
      provider: 'claude',
      health: 'ok',
      setAt: '2026-10-22T10:00:00.000Z',
    },
  }

  it('comes after the agent and GitHub, before the first session', () => {
    const steps = SETUP_STEPS
    expect(steps.indexOf('pay')).toBe(steps.indexOf('github') + 1)
    expect(steps.indexOf('start')).toBe(steps.indexOf('pay') + 1)
    expect(
      setupStep(
        status({ agent: fresh, computer: null }),
        undefined,
        false,
        true,
      ),
    ).toBe('agent')
    expect(
      setupStep(
        status({ agent: connected, computer: null }),
        undefined,
        false,
        true,
      ),
    ).toBe('github')
    expect(
      setupStep(status({ github, computer: null }), undefined, false, true),
    ).toBe('pay')
  })

  it('follows a GitHub skip too, and has no way past it', () => {
    expect(setupStep(status({ computer: null }), undefined, true, true)).toBe(
      'pay',
    )
    expect(setupStep(status({ github }), [], false, true)).toBe('pay')
  })

  it('sends an org that has run work straight to it', () => {
    // Its trial or plan ran out: it is set up, it just has nothing to run on.
    expect(setupStep(status({ github }), [{} as never], false, true)).toBe(
      'pay',
    )
    expect(
      setupStep(status({ agent: fresh }), [{} as never], false, true),
    ).toBe('pay')
  })

  it('stays out of the way with a plan or a live trial', () => {
    expect(
      setupStep(status({ github, computer: null }), undefined, false, false),
    ).toBe('start')
    expect(
      setupStep(status({ github }), [{} as never], false, false),
    ).toBeNull()
  })

  it('counts as done once paid', () => {
    expect(setupItemState(SETUP_STEPS, 'start', 'pay')).toBe('done')
    expect(setupItemState(SETUP_STEPS, 'pay', 'github')).toBe('done')
    expect(setupItemState(SETUP_STEPS, 'pay', 'start')).toBe('upcoming')
  })
})

function session(
  key: string,
  status: ComputerSession['status'],
  updatedAt: string,
): ComputerSession {
  return {
    key,
    title: key,
    channelId: 'C1',
    threadTs: '1.2',
    ownerSlackUserId: null,
    status,
    updatedAt,
    slackUrl: null,
  }
}
