import type { Attachment } from '@opencomputer/sdk/computer'

// What a file the agent sent shows (design 022 5.1), from the store's row and
// how long ago its `attachment.shared` was recorded. The event comes first and
// the bytes after, so a file whose row is not read yet, has no row yet or is
// still uploading is a placeholder. Only an id with no row PLACEHOLDER_MS after
// it was sent is "not available"; an `uploading` row stays a placeholder, since
// a large file or a re-drive after the machine slept can take longer.

export const PLACEHOLDER_MS = 10 * 60_000
// How often the row is read again while it is not settled (by refetch until piece 7 pushes it).
export const REFETCH_MS = 3_000
// ... and once the file is older than PLACEHOLDER_MS, or a read failed twice running.
export const SLOW_REFETCH_MS = 30_000

export type FileView =
  | { state: 'placeholder' }
  | { state: 'shown' }
  | { state: 'failed'; reason: string }
  | { state: 'gone'; reason: string }

const old = (eventAt: string, now: number) => {
  const at = Date.parse(eventAt)
  return Number.isFinite(at) && now - at > PLACEHOLDER_MS
}

// `row`: undefined while not read yet, null when the store has none.
export function fileView(row: Attachment | null | undefined, eventAt: string, now: number): FileView {
  if (row?.state === 'attached' || row?.state === 'ready') return { state: 'shown' }
  if (row?.state === 'failed') return { state: 'failed', reason: row.note ?? 'the file could not be stored' }
  if (row?.state === 'deleted') return { state: 'gone', reason: 'removed' }
  if (row === null && old(eventAt, now)) return { state: 'gone', reason: 'not available' }
  return { state: 'placeholder' }
}

// When to read the row again, or undefined when it is settled for good (shown,
// or deleted). A row can still appear after "not available", and a failed row
// can still be attached: the store reopens it when the runner uploads it again
// (a lost `fail` answer, or the sweep failing it while the machine slept, then
// the re-drive). Both are read again, slowly.
export function nextRead(row: Attachment | null | undefined, eventAt: string, now: number, misses = 0): number | undefined {
  const v = fileView(row, eventAt, now)
  if (v.state === 'shown' || (v.state === 'gone' && row != null)) return undefined
  if (v.state === 'failed') return SLOW_REFETCH_MS
  return old(eventAt, now) || misses >= 2 ? SLOW_REFETCH_MS : REFETCH_MS
}
