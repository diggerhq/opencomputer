import { useContext, useEffect, useState } from 'react'
import type { Attachment, AttachmentShared } from '@opencomputer/sdk/computer'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { MessageFile, MessageImage } from './Attachments'
import { formatBytes, isImage, SessionContext } from './attachment-rules'
import { fileView, REFETCH_MS, settled } from './file-state'
import { I } from './icons'
import { Rich } from './Rich'

// A file the agent sent (design 022 5.1), drawn where it was sent: the image
// inline, any other file as a chip to download, with its caption. Recorded
// before its bytes are stored, so it starts as a placeholder; the store's row
// is read again every REFETCH_MS until it is attached or failed (piece 7 pushes
// it instead), and a placeholder older than ten minutes says "not available".

// The store's row, read until it settles (`undefined` until the first read),
// and when it was last read: a placeholder turns "not available" on a read.
type Read = { row: Attachment | null | undefined; now: number }
function useRow(sid: string, id: string, at: string): Read {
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

const BOX = 'relative flex h-36 w-48 items-center justify-center overflow-hidden rounded-lg border px-2 text-xs'

export function FileItem({ file, run, at }: { file: AttachmentShared; run: string | null; at: string }) {
  const sid = useContext(SessionContext)
  const { row, now } = useRow(sid, file.attachment.id, at)
  const view = fileView(row, at, now)
  const a = file.attachment
  const name = file.title ?? a.name
  const image = isImage(a)
  return (
    <div className="max-w-180" data-slot="file-item" data-state={view.state}>
      {run && <div className="text-muted-foreground text-meta mb-1">{run}</div>}
      {view.state === 'shown' ? (
        image ? <MessageImage a={{ ...a, name }} sending={false} alt={file.alt} /> : <MessageFile a={{ ...a, name }} sending={false} />
      ) : (
        <div
          className={cn(
            image ? BOX : 'bg-background/70 flex h-9 max-w-56 items-center gap-2 rounded-lg border px-2 text-xs',
            view.state === 'placeholder' && 'animate-pulse',
            view.state === 'failed' ? 'border-destructive/50 text-destructive' : 'text-muted-foreground',
          )}
          title={view.state === 'placeholder' ? `${name}: uploading` : `${name}: ${view.reason}`}
        >
          {!image && <span className="flex-none">{I.file}</span>}
          <span className="min-w-0 truncate">{name}</span>
          {!image && <span className="flex-none tabular-nums">{formatBytes(a.bytes)}</span>}
        </div>
      )}
      {(view.state === 'failed' || view.state === 'gone') && (
        <div className={cn('text-meta mt-1', view.state === 'failed' ? 'text-destructive' : 'text-faint')}>
          {view.state === 'failed' ? `Not stored · ${view.reason}` : `Not available${view.reason === 'deleted' ? ' · deleted' : ''}`}
        </div>
      )}
      {file.caption && (
        <div className="mt-2">
          <Rich text={file.caption} size="reading" />
        </div>
      )}
    </div>
  )
}
