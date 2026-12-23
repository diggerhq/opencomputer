import posthog from 'posthog-js'
import {
  trackFirstSessionCompleted,
  type UsagePlanId,
} from '@/lib/billing-onramp'

// Client funnel events. The organization group is set in auth-provider
// (`posthog.group`); these also carry org_id when /me has resolved. Nothing
// here receives a prompt, an email, or a secret.

const FIRST_SESSION_KEY = 'oc.analytics.first_session_completed'
const NEW_MEMBER_MS = 24 * 60 * 60 * 1000

let context: { orgId?: string; memberSinceMs?: number } = {}

/** Remember the signed-in org so events fired outside React still carry it. */
export function setFunnelContext(next: {
  orgId?: string
  memberSince?: string | null
}): void {
  const parsed = next.memberSince ? Date.parse(next.memberSince) : NaN
  context = {
    ...(next.orgId ? { orgId: next.orgId } : {}),
    ...(Number.isFinite(parsed) ? { memberSinceMs: parsed } : {}),
  }
}

export function clearFunnelContext(): void {
  context = {}
}

function orgProps(): { org_id?: string } {
  return context.orgId ? { org_id: context.orgId } : {}
}

/** True when this membership is under a day old; undefined until /me says. */
export function openerNewToOrg(now = Date.now()): boolean | undefined {
  if (context.memberSinceMs == null) return undefined
  return now - context.memberSinceMs < NEW_MEMBER_MS
}

function once(key: string, storage: Storage): boolean {
  try {
    if (storage.getItem(key) === '1') return false
    storage.setItem(key, '1')
    return true
  } catch {
    return true
  }
}

/** The first completed session this browser has shown, upsell or not. */
export function trackFirstCompletedSessionOnce(props: {
  sessionId: string
  usagePlan?: UsagePlanId
}): void {
  if (!once(FIRST_SESSION_KEY, localStorage)) return
  trackFirstSessionCompleted(props)
}

/** A thread or track link landed on the clipboard. */
export function trackLinkCopied(
  target: 'thread' | 'track',
  id?: string,
): void {
  posthog.capture('session.link_copied', {
    target,
    ...(id ? { target_id: id } : {}),
    ...orgProps(),
  })
}

/** Someone other than the owner opened a shared thread. Once per session. */
export function trackShareOpened(sessionId: string): void {
  if (!once(`oc.analytics.share_opened:${sessionId}`, sessionStorage)) return
  const fresh = openerNewToOrg()
  posthog.capture('share.opened_by_other', {
    session_id: sessionId,
    ...orgProps(),
    ...(fresh === undefined ? {} : { new_to_org: fresh }),
  })
}

/** The path the person finished choosing: web, slack, prompt, commands, computer. */
export function trackOnboardingCompleted(path: string): void {
  if (!/^[a-z0-9_-]{1,40}$/.test(path)) return
  if (!once(`oc.analytics.onboarding.completed.${path}`, localStorage)) return
  posthog.capture('onboarding.completed', { path, ...orgProps() })
}
