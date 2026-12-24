import type { Attachment } from '@opencomputer/sdk/computer'

// What a file the agent sent shows (design 022 5.1), from the store's row and
// how long ago its `attachment.shared` was recorded. The event comes first and
// the bytes after, so an id with no row yet, or a row still uploading, is a
// placeholder; one that stays so for PLACEHOLDER_MS is "not available".

export const PLACEHOLDER_MS = 10 * 60_000
// How often the row is read again while it is not settled (by refetch until piece 7 pushes it).
export const REFETCH_MS = 3_000

export type FileView =
  | { state: 'placeholder' }
  | { state: 'shown' }
  | { state: 'failed'; reason: string }
  | { state: 'gone'; reason: string }

// `row`: undefined while not read yet, null when the store has none.
export function fileView(row: Attachment | null | undefined, eventAt: string, now: number): FileView {
  if (row?.state === 'attached' || row?.state === 'ready') return { state: 'shown' }
  if (row?.state === 'failed') return { state: 'failed', reason: row.note ?? 'the file could not be stored' }
  if (row?.state === 'deleted') return { state: 'gone', reason: 'deleted' }
  const at = Date.parse(eventAt)
  if (Number.isFinite(at) && now - at > PLACEHOLDER_MS) return { state: 'gone', reason: 'not available' }
  return { state: 'placeholder' }
}

// Whether the row is worth reading again.
export const settled = (v: FileView) => v.state !== 'placeholder'
