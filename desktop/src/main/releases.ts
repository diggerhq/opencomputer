// How far behind this install is, from the list of releases the release
// workflow keeps beside the feed (releases.json, scripts/publish-release.mjs):
// every version published, oldest first.
import type { AppUpdate } from '../shared/bridge'

export type Release = { version: string; date: string }

/** The releases after `current` that its channel would get, or null when the list does not know it. */
export function missed(list: unknown, current: string): Release[] | null {
  if (!Array.isArray(list)) return null
  const all = list.filter((r): r is Release => typeof r?.version === 'string' && typeof r?.date === 'string')
  const at = all.findIndex((r) => r.version === current)
  if (at < 0) return null
  // A stable install is never offered a prerelease.
  return all.slice(at + 1).filter((r) => current.includes('-') || !r.version.includes('-'))
}

/**
 * What the page shows: `ready` is the version a restart installs; `manual`
 * says this install cannot update itself, so a newer one is a download.
 */
export function appUpdate(ready: string | null, behind: Release[] | null, manual: boolean): AppUpdate | null {
  const facts = { behind: behind?.length || null, since: behind?.[0]?.date ?? null }
  if (ready) return { version: ready, by: 'restart', ...facts }
  if (manual && behind?.length) return { version: behind.at(-1)!.version, by: 'download', ...facts }
  return null
}
