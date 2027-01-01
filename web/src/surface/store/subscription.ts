// The subscription the person's threads run on, as `GET /me` has it
// (services/managed-agents api-session-route.ts `MemberSubscription`).
export type Subscription = {
  provider: 'claude' | 'codex'
  health: 'ok' | 'unchecked' | 'paused' | 'limited' | 'invalid'
  limitedUntil: string | null
  // What runs their threads while it cannot.
  activePlan?: string
  fallback: 'personal' | 'organization' | 'credits' | 'none'
}

export type SubscriptionNotice = {
  // This limit or rejection, so that putting it away does not hide the next one.
  key: string
  text: string
  action: string
}

const NAME = { claude: 'Claude', codex: 'ChatGPT' }
const MEANWHILE = {
  personal: 'Your threads run on another personal plan',
  organization: 'Your threads run on your workspace’s own model access',
  credits: 'Your threads run on OpenComputer credits',
  none: 'Your threads can’t run',
}

function clock(at: Date, now: Date): string {
  const today = at.toDateString() === now.toDateString()
  return at.toLocaleString(undefined, { ...(!today && { weekday: 'short', day: 'numeric', month: 'short' }), hour: 'numeric', minute: '2-digit' })
}

// What to say when a subscription stopped serving its owner's threads. One they paused themselves says nothing.
export function subscriptionNotice(s: Subscription | null | undefined, now: Date): SubscriptionNotice | null {
  if (!s) return null
  const name = NAME[s.provider]
  const meanwhile = s.activePlan ? `Your threads run on “${s.activePlan}”` : MEANWHILE[s.fallback]
  if (s.health === 'invalid')
    return { key: `${s.provider}:invalid${s.activePlan ?? ""}`, text: `Your ${name} login stopped working. ${meanwhile} until you reconnect it.`, action: 'Reconnect' }
  if (s.health !== 'limited') return null
  const until = s.limitedUntil ? new Date(s.limitedUntil) : null
  const known = until && !Number.isNaN(until.getTime())
  // Read before it reset: over by now.
  if (known && until <= now) return null
  return {
    key: `${s.provider}:limited:${s.fallback}:${s.activePlan ?? ""}:${s.limitedUntil ?? ''}`,
    text: s.activePlan
      ? `${s.provider === "codex" ? "Codex" : "Claude"} switched to “${s.activePlan}”.${known ? ` Next reset at ${clock(until, now)}.` : ''}`
      : known ? `Your ${name} plan is at its limit. ${meanwhile} until ${clock(until, now)}.` : `Your ${name} plan is at its limit. ${meanwhile} until it resets.`,
    action: s.activePlan ? 'Manage plans' : 'Change subscription',
  }
}
