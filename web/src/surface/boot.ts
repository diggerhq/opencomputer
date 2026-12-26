import { noteReleaseWorks } from '@/from-device/page'
import {
  forgetSession,
  heldAbout,
  heldSession,
  holdAbout,
  type Principal,
} from '@/lib/held-session'

// The start of the work page (work 178). Its code and its first request leave
// with the entry script, side by side, instead of one after the other. The built
// HTML asks for the same code sooner still (scripts/first-paint.ts).

export const BASE = '/computer/work'
// The Computer API takes the dashboard's cookie (spec 37); Live is `${API}/live`.
export const API = '/api/managed-agents/computer'

export const loadWork = () => import('./web')
export const loadHost = () => import('./host-web')

export function login(): Promise<never> {
  forgetSession()
  noteReleaseWorks()
  const returnTo = location.pathname + location.search
  location.replace(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`)
  return new Promise(() => {})
}

// The principal as the server names it (`usr_…`, not the dashboard's user
// id): every feed frame carries it, and the client drops frames that differ.
async function askPrincipal(): Promise<Principal | 'signed-out'> {
  const feed = await fetch(`${API}/feed?kinds=pref&things=1`, {
    credentials: 'include',
  })
  if (feed.status === 401) return 'signed-out'
  if (!feed.ok) throw new Error(`feed ${feed.status}`)
  const { org, subject } = (await feed.json()) as Principal
  return { org, subject }
}

let early: Promise<Principal | 'signed-out'> | null = null

export async function principalOf(user: {
  id: string
  orgId: string
}): Promise<Principal> {
  const known = heldAbout(user)?.principal
  if (known) return known
  const asked = early
  early = null
  let p = asked ? await asked.catch(() => null) : null
  // Asked before `/me` answered: only good if it is about the same organization.
  if (!p || (p !== 'signed-out' && p.org !== user.orgId))
    p = await askPrincipal()
  if (p === 'signed-out') return login()
  holdAbout(user, { principal: p })
  return p
}

/** Called by the entry script, before the first render. */
export function warmWork() {
  const held = heldSession()
  const { pathname } = location
  const work = pathname === BASE || pathname.startsWith(`${BASE}/`)
  if (!work && !(pathname === '/' && held?.used)) return
  // A failure here is met again, and handled, where the page needs it.
  void loadWork().catch(() => {})
  void loadHost().catch(() => {})
  if (import.meta.env.VITE_PREVIEW === '1' || !work || held?.principal) return
  early = askPrincipal()
  early.catch(() => {})
}
