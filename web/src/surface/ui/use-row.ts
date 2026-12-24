import { useEffect, useState } from 'react'
import type { Attachment } from '@opencomputer/sdk/computer'
import { useSurface } from '../hooks'
import { nextRead } from './file-state'

// A file's row in the store, read until it settles (piece 7 pushes it instead):
// a file the agent sent (FileItem) and a person's Slack file (SlackFileChip).

// The store's row, read until it settles (`undefined` until the first read
// lands), and when it was last read. A failed read keeps the last row and is
// tried again. A settled row (shown or deleted, never failed: the store reopens
// a failed row when the runner uploads it again) is kept for the page's life, so a file scrolled
// back into the virtualised list draws at once, with no read.
type Read = { row: Attachment | null | undefined; now: number }
const settledRows = new Map<string, Attachment>()
// `external`: a person's Slack file, for which no row is the usual end (a turn let pass, a linked file, `slackFiles:
// link`): a missing or failed row is read slowly after the first ten minutes (a copy taken late in a long turn
// still lands), and not again once the message is an hour old.
export const EXTERNAL_WATCH_MS = 60 * 60_000
export function useRow(sid: string, id: string, at: string, external = false): Read {
  const surface = useSurface()
  const key = `${sid}/${id}`
  const [read, setRead] = useState<Read>(() => ({ row: settledRows.get(key), now: Date.now() }))
  useEffect(() => {
    if (!sid || settledRows.has(key)) return
    let gone = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let row: Attachment | null | undefined
    let misses = 0
    const again = async () => {
      const next = await surface.attachment(sid, id).then(
        (r) => r,
        () => undefined,
      )
      if (gone) return
      const now = Date.now()
      if (next === undefined) misses++
      else {
        misses = 0
        row = next
      }
      setRead({ row, now })
      const wait = external && (row === null || row?.state === 'failed') && now - Date.parse(at) > EXTERNAL_WATCH_MS ? undefined : nextRead(row, at, now, misses)
      if (wait === undefined) {
        if (row) settledRows.set(key, row)
      } else timer = setTimeout(() => void again(), wait)
    }
    void again()
    return () => {
      gone = true
      clearTimeout(timer)
    }
  }, [surface, sid, id, at, key])
  return read
}
