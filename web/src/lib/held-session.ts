import { MeResponseSchema, type MeResponse } from '@/api/schemas'

// Who was here last, kept on the device (work 178), so a returning person's
// page is drawn before `/me` answers. `/me` is still asked every time and its
// answer replaces this one.
//
// Used only when the edge named the same person and organization on this very
// page load (`oc_who`, set from the verified session cookie). An expired
// session, another account or another organization never sees it.

export interface Principal {
  org: string
  subject: string
}

interface Held {
  me: MeResponse
  /** The computer's own name for this person, once it has given it. */
  principal?: Principal
  /** The server has shown this workspace to be in use: `/` is its work. */
  used?: boolean
}

const KEY = 'oc:held-session'

const same = (a: MeResponse, b: { id: string; orgId: string }) =>
  a.id === b.id && a.orgId === b.orgId

function read(): Held | null {
  try {
    const who = /(?:^|;\s*)oc_who=([^;]*)/.exec(document.cookie)?.[1]
    const raw = localStorage.getItem(KEY)
    if (!who || !raw) return null
    const v = JSON.parse(raw) as Partial<Held>
    const me = MeResponseSchema.safeParse(v.me)
    if (!me.success || who !== `${me.data.orgId}.${me.data.id}`) return null
    const p = v.principal
    return {
      me: me.data,
      ...(typeof p?.org === 'string' && typeof p.subject === 'string'
        ? { principal: { org: p.org, subject: p.subject } }
        : {}),
      ...(v.used === true ? { used: true } : {}),
    }
  } catch {
    return null // No storage, or not ours: ask the server, as on a first visit.
  }
}

// This tab's own: another tab may switch organization under the stored one.
let held: Held | null | undefined

export function heldSession(): Held | null {
  return (held ??= read())
}

function write(next: Held | null) {
  held = next
  try {
    if (next) localStorage.setItem(KEY, JSON.stringify(next))
    else localStorage.removeItem(KEY)
  } catch {
    // Kept for this page only.
  }
}

/** `/me` answered: what was learnt about somebody else goes. */
export function holdMe(me: MeResponse) {
  const now = heldSession()
  write(now && same(now.me, me) ? { ...now, me } : { me })
}

/** Something learnt about `user`, kept only while they are the one held. */
export function holdAbout(
  user: { id: string; orgId: string },
  what: Omit<Held, 'me'>,
) {
  const now = heldSession()
  if (now && same(now.me, user)) write({ ...now, ...what })
}

/** What is held about `user`, and nobody else. */
export function heldAbout(user: { id: string; orgId: string }): Held | null {
  const now = heldSession()
  return now && same(now.me, user) ? now : null
}

/** Signed out, or the session is gone. */
export function forgetSession() {
  write(null)
}
