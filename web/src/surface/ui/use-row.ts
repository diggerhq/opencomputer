import { useEffect, useState } from 'react'
import type { Attachment } from '@opencomputer/sdk/computer'
import { useSurface } from '../hooks'
import { fileView, REFETCH_MS, settled } from './file-state'

// A file's row in the store, read again every REFETCH_MS until it settles (piece 7 pushes it instead):
// a file the agent sent (FileItem) and a person's Slack file (SlackFileChip).

// The store's row, read until it settles (`undefined` until the first read),
// and when it was last read: a placeholder turns "not available" on a read.
type Read = { row: Attachment | null | undefined; now: number }
export function useRow(sid: string, id: string, at: string): Read {
  const surface = useSurface()
  const [read, setRead] = useState<Read>(() => ({ row: undefined, now: Date.now() }))
  useEffect(() => {
    if (!sid) return
    let gone = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const again = async () => {
      const next = await surface.attachment(sid, id).catch(() => undefined)
      if (gone) return
      const now = Date.now()
      setRead((r) => ({ row: next === undefined ? r.row : next, now }))
      if (!settled(fileView(next, at, now))) timer = setTimeout(() => void again(), REFETCH_MS)
    }
    void again()
    return () => {
      gone = true
      clearTimeout(timer)
    }
  }, [surface, sid, id, at])
  return read
}
