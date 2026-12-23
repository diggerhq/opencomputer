// Which work app a person gets at /computer/work.
//
// A TEMPORARY GATE (work 174, section 4.2, in the knowledge repository:
// work/174-conversations-and-inspect-build.md).
//   Why a plain deploy is not enough: the new UI has to be lived in on real
//     threads before it becomes everyone's, and other people's UI must not
//     move until then.
//   Supported states, both on the migrated store (one store, one Org, one
//     runner; nothing but the web tree forks):
//       'tracks'  src/surface: today's app. It does not announce `things`, so
//                 the server sends it `track` and `place` rows projected from
//                 threads (services/managed-agents legacy-projection.ts).
//                 Everyone, by default. The desktop app is always this one.
//       'things'  src/surface-things: threads with parents. A person whose
//                 pref `work.ui` is "things".
//   Owner: Igor.
//   Removed by: pull request C of 4.2, when the person says the new UI is the
//     default: this file, src/surface and the projection are deleted.
//
// The pref is per person and per org, and is set without a console by opening
// /computer/work?ui=things; ?ui=tracks goes back, which is what the new UI's
// "Old app" link does.

export type WorkUi = 'tracks' | 'things'

export const UI_PREF = 'work.ui'
export const UI_PARAM = 'ui'

const API = '/api/managed-agents/computer'

const asUi = (v: unknown): WorkUi | null =>
  v === 'things' || v === 'tracks' ? v : null

/** What `?ui=` asks for, or null when it asks for neither tree. */
export function askedUi(search: string): WorkUi | null {
  return asUi(new URLSearchParams(search).get(UI_PARAM))
}

/** The address without `?ui=`, so a reload or a copied link does not set the pref again. */
export function withoutAsk(pathname: string, search: string): string {
  const q = new URLSearchParams(search)
  q.delete(UI_PARAM)
  const rest = q.toString()
  return rest ? `${pathname}?${rest}` : pathname
}

/** The person's UI among their pref rows: the old one unless the pref says "things". */
export function uiOf(rows: unknown): WorkUi {
  if (!Array.isArray(rows)) return 'tracks'
  for (const row of rows as {
    kind?: unknown
    key?: unknown
    value?: unknown
  }[])
    if (row?.kind === 'pref' && row.key === UI_PREF)
      return asUi(row.value) ?? 'tracks'
  return 'tracks'
}

/**
 * The tree to load. `?ui=` is written to the pref first and then wins; with
 * none, the pref decides. Whatever fails (signed out, offline, a server from
 * before prefs) gives the old tree, which handles each of those itself.
 * `demo`: recorded data and no API (`?fake`, a preview build), so only `?ui=`.
 */
export async function chooseUi(o: {
  search: string
  fetch: typeof fetch
  demo?: boolean
}): Promise<WorkUi> {
  const asked = askedUi(o.search)
  if (o.demo) return asked ?? 'tracks'
  try {
    if (asked) {
      const put = await o.fetch(`${API}/work/prefs/${UI_PREF}`, {
        method: 'PUT',
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': `ui_${crypto.randomUUID()}`,
        },
        body: JSON.stringify({ value: asked }),
      })
      // Not written: the pref as it stands decides, so what shows is what a reload shows.
      if (put.ok) return asked
    }
    const feed = await o.fetch(`${API}/feed?kinds=pref`, {
      credentials: 'include',
    })
    if (!feed.ok) return 'tracks'
    return uiOf(((await feed.json()) as { rows?: unknown }).rows)
  } catch {
    return 'tracks'
  }
}
