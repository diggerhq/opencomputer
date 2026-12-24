import { useContext, useEffect, useState } from 'react'
import type { Attachment, AttachmentShared } from '@opencomputer/sdk/computer'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { MessageFile, MessageImage } from './Attachments'
import { formatBytes, isImage, SessionContext } from './attachment-rules'
import { fileView, nextRead } from './file-state'
import { I } from './icons'
import { Rich } from './Rich'

// A file the agent sent (design 022 5.1), drawn where it was sent: the image
// inline, any other file as a chip to download, with its caption. Recorded
// before its bytes are stored, so it starts as a placeholder; the store's row
// is read again every REFETCH_MS until it is attached or failed (piece 7 pushes
// it instead), and an id still with no row ten minutes after it was sent says "not available".

// The store's row, read until it settles (`undefined` until the first read
// lands), and when it was last read. A failed read keeps the last row and is
// tried again. A settled row (shown or deleted, never failed: the store reopens
// a failed row when the runner uploads it again) is kept for the page's life, so a file scrolled
// back into the virtualised list draws at once, with no read.
type Read = { row: Attachment | null | undefined; now: number }
const settledRows = new Map<string, Attachment>()
function useRow(sid: string, id: string, at: string): Read {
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
      const wait = nextRead(row, at, now, misses)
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

// The title names the file in the app; the download keeps the file's extension.
const withExt = (title: string, name: string) => {
  const ext = /\.[^./]+$/.exec(name)?.[0]
  return ext && !title.toLowerCase().endsWith(ext.toLowerCase()) ? title + ext : title
}

const BOX = 'relative flex h-36 w-48 items-center justify-center overflow-hidden rounded-lg border px-2 text-xs'

export function FileItem({ file, run, at }: { file: AttachmentShared; run: string | null; at: string }) {
  const sid = useContext(SessionContext)
  const { row, now } = useRow(sid, file.attachment.id, at)
  const view = fileView(row, at, now)
  const a = file.attachment
  const name = file.title ? withExt(file.title, a.name) : a.name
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
          {view.state === 'failed' ? `Not stored · ${view.reason}` : view.reason === 'removed' ? 'Removed' : 'Not available'}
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
