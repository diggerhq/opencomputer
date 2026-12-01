// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from 'vitest'

const capture = vi.hoisted(() => vi.fn())
vi.mock('posthog-js', () => ({ default: { capture } }))

import {
  clearFunnelContext,
  openerNewToOrg,
  setFunnelContext,
  trackFirstCompletedSessionOnce,
  trackLinkCopied,
  trackOnboardingCompleted,
  trackShareOpened,
} from './funnel-analytics'

describe('client funnel events', () => {
  beforeEach(() => {
    capture.mockClear()
    localStorage.clear()
    sessionStorage.clear()
    clearFunnelContext()
  })

  it('fires first_session_completed once, whatever the plan', () => {
    trackFirstCompletedSessionOnce({ sessionId: 'cs_1', usagePlan: 'pro' })
    trackFirstCompletedSessionOnce({ sessionId: 'cs_2', usagePlan: 'trial' })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(capture).toHaveBeenCalledWith('first_session_completed', {
      sessionId: 'cs_1',
      usagePlan: 'pro',
    })
  })

  it('copies a link and opens a share once, with whether the opener just joined', () => {
    setFunnelContext({
      orgId: 'org_1',
      memberSince: new Date(Date.now() - 60_000).toISOString(),
    })
    expect(openerNewToOrg()).toBe(true)
    trackLinkCopied('thread', 'cs_1')
    trackShareOpened('cs_1')
    trackShareOpened('cs_1')
    expect(capture).toHaveBeenCalledWith('session.link_copied', {
      target: 'thread',
      target_id: 'cs_1',
      org_id: 'org_1',
    })
    expect(capture).toHaveBeenCalledWith('share.opened_by_other', {
      session_id: 'cs_1',
      org_id: 'org_1',
      new_to_org: true,
    })
    expect(capture).toHaveBeenCalledTimes(2)
  })

  it('records each onboarding path once and ignores a free-form path', () => {
    setFunnelContext({ orgId: 'org_1', memberSince: null })
    trackOnboardingCompleted('prompt')
    trackOnboardingCompleted('prompt')
    trackOnboardingCompleted('commands')
    trackOnboardingCompleted('not a path')
    expect(capture).toHaveBeenNthCalledWith(1, 'onboarding.completed', {
      path: 'prompt',
      org_id: 'org_1',
    })
    expect(capture).toHaveBeenNthCalledWith(2, 'onboarding.completed', {
      path: 'commands',
      org_id: 'org_1',
    })
    expect(capture).toHaveBeenCalledTimes(2)
  })
})
