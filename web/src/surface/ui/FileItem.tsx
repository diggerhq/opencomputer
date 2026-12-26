import { useContext } from 'react'
import type { AttachmentShared } from '@opencomputer/sdk/computer'
import { cn } from '@/lib/utils'
import { ImagePlaceholder, MessageFile, MessageImage } from './Attachments'
import { formatBytes, isImage, SessionContext } from './attachment-rules'
import { fileView } from './file-state'
import { useRow } from './use-row'
import { I } from './icons'
import { Rich } from './Rich'

// A file the agent sent (design 022 5.1), drawn where it was sent: the image
// inline, any other file as a chip to download, with its caption. Recorded
// before its bytes are stored, so it starts as a placeholder; the store's row
// is read again every REFETCH_MS until it is attached or failed (piece 7 pushes
// it instead), and an id still with no row ten minutes after it was sent says "not available".

// The title names the file in the app; the download keeps the file's extension.
const withExt = (title: string, name: string) => {
  const ext = /\.[^./]+$/.exec(name)?.[0]
  return ext && !title.toLowerCase().endsWith(ext.toLowerCase()) ? title + ext : title
}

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
        image ? <MessageImage a={{ ...a, name }} sending={false} alt={file.alt} size="large" /> : <MessageFile a={{ ...a, name }} sending={false} />
      ) : image ? (
        <ImagePlaceholder
          id={a.id}
          name={name}
          size="large"
          busy={view.state === 'placeholder'}
          tone={view.state === 'failed' ? 'failed' : undefined}
          title={view.state === 'placeholder' ? `${name}: uploading` : `${name}: ${view.reason}`}
        />
      ) : (
        <div
          className={cn(
            'bg-background/70 flex h-9 max-w-56 items-center gap-2 rounded-lg border px-2 text-xs',
            view.state === 'placeholder' && 'animate-pulse',
            view.state === 'failed' ? 'border-destructive/50 text-destructive' : 'text-muted-foreground',
          )}
          title={view.state === 'placeholder' ? `${name}: uploading` : `${name}: ${view.reason}`}
        >
          <span className="flex-none">{I.file}</span>
          <span className="min-w-0 truncate">{name}</span>
          <span className="flex-none tabular-nums">{formatBytes(a.bytes)}</span>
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
