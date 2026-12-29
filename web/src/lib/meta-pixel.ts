// Meta Pixel on the app, the same Pixel opencomputer.dev loads, so a Meta ad
// campaign sees what happens after the landing page: AgentConnected when
// setup connects a coding agent, InitiateCheckout when checkout opens and
// Purchase when a paid plan activates. Signups and the
// server-side copy of each Purchase go through the edge's Conversions API
// (cloudflare-workers/api-edge/src/meta_capi.ts); a Purchase carries the same
// event id there and here, so Meta counts it once.
//
// Only on app.opencomputer.dev: never in dev, previews, desktop or self-host.
// Nothing here receives an email, a prompt or a secret.

import type { UsagePlanId } from '@/lib/billing-onramp'
import { SELFHOST } from '@/lib/selfhost'

const PIXEL_ID = '1692290152295042'
const APP_HOST = 'app.opencomputer.dev'

type Fbq = ((...args: unknown[]) => void) & {
  callMethod?: (...args: unknown[]) => void
  queue: unknown[]
  push: Fbq
  loaded: boolean
  version: string
}

declare global {
  interface Window {
    fbq?: Fbq
    _fbq?: Fbq
  }
}

let orgId: string | undefined
let lastPath: string | undefined

function enabled(): boolean {
  return !SELFHOST && window.location.hostname === APP_HOST
}

/** Meta's standard base snippet, loaded once. */
export function initMetaPixel(): void {
  if (!enabled() || window.fbq) return
  const fbq = function (...args: unknown[]) {
    if (fbq.callMethod) fbq.callMethod(...args)
    else fbq.queue.push(args)
  } as Fbq
  fbq.push = fbq
  fbq.loaded = true
  fbq.version = '2.0'
  fbq.queue = []
  window.fbq = fbq
  window._fbq = fbq
  const script = document.createElement('script')
  script.async = true
  script.src = 'https://connect.facebook.net/en_US/fbevents.js'
  document.head.appendChild(script)
  fbq('init', PIXEL_ID)
}

/** The signed-in org, for the Purchase event id the edge also uses. */
export function setMetaOrg(next: string | undefined): void {
  orgId = next
}

/** A PageView per route; the app is a single page, so the router calls this. */
export function metaPageView(path: string): void {
  if (!window.fbq || path === lastPath) return
  lastPath = path
  window.fbq('track', 'PageView')
}

/** A custom event; the edge sends the same id with the signup's click ids. */
export function metaAgentConnected(): void {
  if (!window.fbq || !orgId) return
  window.fbq(
    'trackCustom',
    'AgentConnected',
    {},
    { eventID: `agent_connected:${orgId}` },
  )
}

export function metaInitiateCheckout(plan: string): void {
  window.fbq?.('track', 'InitiateCheckout', { content_ids: [plan] })
}

// The plan's first-month price; the edge's event carries the authoritative
// value and, with the same id, wins Meta's deduplication either way.
const PLAN_PRICE_USD: Partial<Record<UsagePlanId, number>> = {
  pro: 20,
  max: 200,
}

export function metaPurchase(plan: UsagePlanId): void {
  if (!window.fbq || !orgId) return
  const value = PLAN_PRICE_USD[plan]
  window.fbq(
    'track',
    'Purchase',
    { content_ids: [plan], ...(value ? { value, currency: 'USD' } : {}) },
    { eventID: `purchase:${orgId}:${plan}` },
  )
}
