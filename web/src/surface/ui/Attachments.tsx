import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Dialog as DialogPrimitive } from 'radix-ui'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import type { ItemAttachment } from '../store/transcript'
import { formatBytes, isImage, SessionContext } from './attachment-rules'
import { fileView } from './file-state'
import { I } from './icons'
import { Tip } from './Tip'
import { useRow } from './use-row'

// Files on messages (work 126): the chips under a composer while they upload,
// and the chips on a sent message. An image is shown as a thumbnail: from the
// file itself while this page still has it (it was attached here), and once
// sent from a signed URL of the server, straight in an `<img src>`. The URL is
// its own authority and short-lived; the client keeps it until it nears its end.

// An object URL of a file this page holds, revoked when it is no longer shown.
function useLocalUrl(blob: Blob | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!blob) return
    // The URL is a resource made here and revoked in the cleanup; publishing
    // it is the one render this effect causes.
    const made = URL.createObjectURL(blob)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUrl(made)
    return () => {
      URL.revokeObjectURL(made)
      setUrl(null)
    }
  }, [blob])
  return url
}

const CHIP = 'bg-background/70 text-foreground flex h-9 max-w-56 items-center gap-2 rounded-lg border px-2 text-xs'

// ---- under the composer ----

export function DraftChip({ id, draftKey }: { id: string; draftKey: string }) {
  const surface = useSurface()
  const a = useS((s) => s.attachments.find((x) => x.id === id))
  const image = a && isImage(a)
  // After a reload the page has no bytes: a plain file chip.
  const url = useLocalUrl(image ? surface.attachmentBlob(id) : undefined)
  if (!a) return null
  const failed = a.state === 'failed'
  const pct = Math.round(a.progress * 100)
  const title = failed ? `${a.name}: ${a.error?.reason ?? 'the upload failed'}` : a.state === 'ready' ? a.name : `${a.name}: ${a.state === 'uploading' ? `uploading, ${pct}%` : 'waiting to upload'}`
  return (
    <div
      className={cn(CHIP, 'relative overflow-hidden pr-1', failed && 'border-destructive/50 text-destructive')}
      data-state={a.state}
      title={title}
    >
      {url ? (
        <img src={url} alt="" className="size-6 flex-none rounded object-cover" />
      ) : (
        <span className="text-muted-foreground flex-none">{I.file}</span>
      )}
      <span className="min-w-0 flex-1 truncate">{a.name}</span>
      <span className={cn('flex-none tabular-nums', failed ? 'text-destructive/80' : 'text-muted-foreground')}>
        {failed ? 'Failed' : a.state === 'ready' ? formatBytes(a.bytes) : a.state === 'uploading' ? `${pct}%` : 'Waiting'}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        className="text-muted-foreground hover:text-foreground -mr-0.5 flex-none"
        aria-label={`Remove ${a.name}`}
        onClick={() => surface.removeAttachment(draftKey, id)}
      >
        {I.x}
      </Button>
      {!failed && a.state !== 'ready' && (
        <span
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`Uploading ${a.name}`}
          className="bg-primary/70 absolute inset-x-0 bottom-0 h-0.5 transition-[width] duration-200"
          style={{ width: `${pct}%` }}
        />
      )}
    </div>
  )
}

// `ids`: the draft's, of which only those the client still holds are drawn
// (one sent or dropped elsewhere leaves an id behind).
// The paperclip under a composer.
export function AttachButton({ onFiles }: { onFiles: (files: FileList | null) => void }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        className="hidden"
        aria-hidden
        tabIndex={-1}
        onChange={(e) => {
          onFiles(e.target.files)
          e.target.value = ''
        }}
      />
      <Tip label="Attach files">
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Attach files" onClick={() => input.current?.click()}>
          {I.attach}
        </Button>
      </Tip>
    </>
  )
}

export function DraftChips({ draftKey, ids }: { draftKey: string; ids: string[] }) {
  const held = useS((s) => s.attachments)
  const shown = ids.filter((id) => held.some((a) => a.id === id))
  if (!shown.length) return null
  return (
    <div className="flex flex-wrap gap-1.5 px-1.5 pt-1" data-slot="draft-attachments">
      {shown.map((id) => (
        <DraftChip key={id} id={id} draftKey={draftKey} />
      ))}
    </div>
  )
}

// ---- on a message ----

// An image is drawn in its own shape: a fixed height, and the width its
// proportions give, within bounds (only a very wide or very tall one is
// cropped). Until it has loaded, the box is 4:3 at that height. `thumb` is a
// picture on a person's message, a row of them at one height; `large` is one
// the agent sent, which may be a chart or a screenshot meant to be read, and
// is never cropped: a wide one is as wide as the measure lets it be.
export type ImageSize = 'thumb' | 'large'
const SIZE = { thumb: { h: 160, min: 96, max: 320 }, large: { h: 320, min: 160, max: 640 } } as const
const DEFAULT_RATIO = 4 / 3

function frame(size: ImageSize, ratio: number) {
  const { h, min, max } = SIZE[size]
  const w = Math.min(max, Math.max(min, ratio * h))
  // A large one keeps its proportions when it is clamped to the widest; a thumb keeps the row's height.
  const height = size === 'large' ? Math.min(h, w / ratio) : h
  return { width: `min(100%, ${Math.round(w)}px)`, aspectRatio: `${Math.round(w)} / ${Math.round(height)}` }
}

const FRAME = 'relative block overflow-hidden rounded-xl bg-muted/60 ring-1 ring-inset ring-black/5 dark:ring-white/10'

// What stands where an image will be: its frame, quiet, with the file's name.
export function ImagePlaceholder({ name, size, busy, tone, title, children }: { name: string; size: ImageSize; busy?: boolean; tone?: 'failed'; title?: string; children?: ReactNode }) {
  return (
    <span
      className={cn(FRAME, 'text-muted-foreground flex flex-col items-center justify-center gap-1.5 px-3 text-xs', busy && 'animate-pulse', tone === 'failed' && 'text-destructive ring-destructive/40')}
      style={frame(size, DEFAULT_RATIO)}
      title={title ?? name}
      data-slot="image-placeholder"
    >
      <span className="opacity-60">{I.image}</span>
      <span className="max-w-full truncate">{name}</span>
      {children}
    </span>
  )
}

// The images of one message, so the viewer can step from one to the next.
type Shown = { a: ItemAttachment; url: string; alt: string | null }
type Group = { put: (id: string, shown: Shown | null) => void; open: (id: string) => void }
const GroupContext = createContext<Group | null>(null)

export function ImageGroup({ order, children }: { order: string[]; children: ReactNode }) {
  const [shown, setShown] = useState<Record<string, Shown>>({})
  const [at, setAt] = useState<string | null>(null)
  const group = useMemo<Group>(
    () => ({
      put: (id, s) =>
        setShown((m) => {
          if (s ? m[id]?.url === s.url && m[id]?.alt === s.alt && m[id]?.a.name === s.a.name : !m[id]) return m
          const next = { ...m }
          if (s) next[id] = s
          else delete next[id]
          return next
        }),
      open: setAt,
    }),
    [],
  )
  const items = order.map((id) => shown[id]).filter((s): s is Shown => !!s)
  const index = items.findIndex((s) => s.a.id === at)
  return (
    <GroupContext.Provider value={group}>
      {children}
      {index >= 0 && <Viewer items={items} index={index} onIndex={(i) => setAt(items[i].a.id)} onClose={() => setAt(null)} />}
    </GroupContext.Provider>
  )
}

// `alt`: the agent's description of an image it sent (design 022 5.1); else its name.
export function MessageImage(props: { a: ItemAttachment; sending: boolean; alt?: string | null; size?: ImageSize }) {
  // One drawn on its own (a file the agent sent) is a group of one.
  if (!useContext(GroupContext))
    return (
      <ImageGroup order={[props.a.id]}>
        <Thumb {...props} />
      </ImageGroup>
    )
  return <Thumb {...props} />
}

function Thumb({ a, sending, alt, size = 'thumb' }: { a: ItemAttachment; sending: boolean; alt?: string | null; size?: ImageSize }) {
  const surface = useSurface()
  const sid = useContext(SessionContext)
  const group = useContext(GroupContext)!
  // The file, when it was attached in this page: taken once and shown from
  // then on, so the picture does not change when the message is accepted.
  const [blob] = useState(() => surface.attachmentBlob(a.id))
  const local = useLocalUrl(blob)
  // Else the server's, once it has the message.
  const [signed, setSigned] = useState<string | null>(null)
  const [ratio, setRatio] = useState(DEFAULT_RATIO)
  const ask = !blob && !sending
  useEffect(() => {
    if (!ask) return
    let gone = false
    surface.client.attachmentUrl(sid, a.id).then(
      (url) => void (gone || setSigned(url)),
      () => {},
    )
    return () => {
      gone = true
    }
  }, [surface, ask, sid, a.id])
  const url = local ?? signed
  const label = alt ?? a.name
  useEffect(() => {
    group.put(a.id, url ? { a, url, alt: alt ?? null } : null)
  }, [group, a, url, alt])
  useEffect(() => () => group.put(a.id, null), [group, a.id])
  const uploading = sending && a.upload !== 'ready'
  if (!url)
    return (
      <ImagePlaceholder name={a.name} size={size} busy={ask}>
        {uploading && <Progress a={a} />}
      </ImagePlaceholder>
    )
  return (
    <button
      type="button"
      className={cn(FRAME, 'group cursor-zoom-in outline-none focus-visible:focus-ring')}
      style={frame(size, ratio)}
      title={a.name}
      aria-label={`Open ${a.name}`}
      onClick={() => group.open(a.id)}
    >
      <img
        src={url}
        alt={label}
        loading="lazy"
        decoding="async"
        className="size-full object-cover transition-[filter] duration-150 group-hover:brightness-[0.92]"
        onLoad={(e) => {
          const { naturalWidth: w, naturalHeight: h } = e.currentTarget
          if (w && h) setRatio(w / h)
        }}
      />
      {uploading && <Progress a={a} />}
    </button>
  )
}

// The image full size, over a dark page: its name and size, a download, and
// the message's other images a step away (the arrows, or the arrow keys).
function Viewer({ items, index, onIndex, onClose }: { items: Shown[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const { a, url, alt } = items[index]
  const { busy, download } = useDownload(a)
  const many = items.length > 1
  const step = (d: number) => onIndex((index + d + items.length) % items.length)
  const chrome = 'text-white/80 hover:text-white hover:bg-white/10 flex size-9 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-white/60'
  return (
    <DialogPrimitive.Root open onOpenChange={(o) => o || onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 fixed inset-0 z-50 bg-black/85 backdrop-blur-sm duration-150" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 fixed inset-0 z-50 flex flex-col duration-150 outline-none"
          data-slot="image-viewer"
          onKeyDown={(e) => {
            if (!many) return
            if (e.key === 'ArrowLeft') step(-1)
            else if (e.key === 'ArrowRight') step(1)
            else return
            e.preventDefault()
          }}
        >
          <div className="flex h-14 flex-none items-center gap-3 pr-3 pl-5 text-white">
            <DialogPrimitive.Title className="min-w-0 truncate text-sm font-medium">{a.name}</DialogPrimitive.Title>
            <span className="flex-none text-xs text-white/50 tabular-nums">
              {[formatBytes(a.bytes), many && `${index + 1} of ${items.length}`].filter(Boolean).join(' · ')}
            </span>
            <div className="ml-auto flex flex-none items-center gap-1">
              <button type="button" className={chrome} aria-label={`Download ${a.name}`} disabled={busy} onClick={() => void download()}>
                {I.downloadLg}
              </button>
              <DialogPrimitive.Close className={chrome} aria-label="Close">
                {I.closeLg}
              </DialogPrimitive.Close>
            </div>
          </div>
          {/* A click beside the image closes it, as Escape and the close button do from the keyboard. */}
          {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
          <div
            className="relative flex min-h-0 flex-1 items-center justify-center px-4 pb-8 sm:px-20"
            onClick={(e) => {
              if (e.target === e.currentTarget) onClose()
            }}
          >
            <img
              key={a.id}
              src={url}
              alt={alt ?? a.name}
              className="animate-in fade-in-0 zoom-in-98 max-h-full max-w-full rounded-lg object-contain shadow-2xl duration-150"
            />
            {many && (
              <>
                <button type="button" className={cn(chrome, 'absolute left-3 size-10 bg-white/10')} aria-label="Previous image" onClick={() => step(-1)}>
                  {I.prev}
                </button>
                <button type="button" className={cn(chrome, 'absolute right-3 size-10 bg-white/10')} aria-label="Next image" onClick={() => step(1)}>
                  {I.next}
                </button>
              </>
            )}
          </div>
          {alt && alt !== a.name && <p className="mx-auto -mt-4 mb-5 max-w-180 flex-none px-6 text-center text-xs text-white/60">{alt}</p>}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

// The browser fetches the file itself, from a signed URL that says
// "attachment": nothing of it is held in this page. The Mac app does not
// navigate away from itself, so there the URL goes to the browser.
function useDownload(a: ItemAttachment) {
  const surface = useSurface()
  const sid = useContext(SessionContext)
  const [busy, setBusy] = useState(false)
  const download = async () => {
    setBusy(true)
    try {
      const url = await surface.client.attachmentUrl(sid, a.id, { download: true })
      if (surface.host.platform === 'desktop') surface.openExternal(url)
      else {
        const link = document.createElement('a')
        link.href = url
        link.download = a.name
        link.rel = 'noopener'
        link.click()
      }
    } catch {
      surface.toast({ text: `Could not download ${a.name}`, tone: 'error' })
    } finally {
      setBusy(false)
    }
  }
  return { busy, download }
}

function Progress({ a }: { a: ItemAttachment }) {
  const pct = Math.round((a.progress ?? 0) * 100)
  return (
    <span
      role="progressbar"
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={`Uploading ${a.name}`}
      className="bg-primary/70 absolute inset-x-0 bottom-0 h-0.5 transition-[width] duration-200"
      style={{ width: `${pct}%` }}
    />
  )
}

export function MessageFile({ a, sending }: { a: ItemAttachment; sending: boolean }) {
  const { busy, download } = useDownload(a)
  const failed = sending && a.upload === 'failed'
  return (
    <button
      type="button"
      className={cn(CHIP, 'hover:bg-background relative overflow-hidden outline-none focus-visible:focus-ring', failed && 'border-destructive/50 text-destructive')}
      title={failed ? `${a.name}: ${a.error ?? 'the upload failed'}` : sending ? a.name : `Download ${a.name}`}
      disabled={busy || sending}
      onClick={() => void download()}
    >
      <span className="text-muted-foreground flex-none">{I.file}</span>
      <span className="min-w-0 flex-1 truncate">{a.name}</span>
      <span className="text-muted-foreground flex-none tabular-nums">
        {failed ? 'Failed' : sending && a.upload !== 'ready' ? `${Math.round((a.progress ?? 0) * 100)}%` : formatBytes(a.bytes)}
      </span>
      {!sending && <span className="text-muted-foreground flex-none">{I.download}</span>}
      {sending && a.upload !== 'ready' && !failed && <Progress a={a} />}
    </button>
  )
}

// A person's Slack file (design 022 5.3): a chip that opens it in Slack until the store's row is readable, then the
// file itself. One the agent did not take the turn of never gets a row, and stays a link; so does one that failed.
// `at`: when its message was recorded; a row not seen within the hour after it is not looked for again (use-row.ts).
export function SlackFileChip({ a, at }: { a: ItemAttachment & { external: { url: string } }; at: string }) {
  const surface = useSurface()
  const sid = useContext(SessionContext)
  const { row, now } = useRow(sid, a.id, at, true)
  if (fileView(row, at, now).state === 'shown') return isImage(a) ? <MessageImage a={a} sending={false} /> : <MessageFile a={a} sending={false} />
  const url = a.external.url
  // Only Slack's https pages are opened; the schema takes any string.
  if (!/^https:\/\//.test(url))
    return (
      <span className={CHIP} data-slot="slack-file" title={a.name}>
        <span className="text-muted-foreground flex-none">{I.file}</span>
        <span className="min-w-0 flex-1 truncate">{a.name}</span>
        <span className="text-muted-foreground flex-none">Slack</span>
      </span>
    )
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(CHIP, 'hover:bg-background outline-none focus-visible:focus-ring')}
      title={`Open ${a.name} in Slack`}
      data-slot="slack-file"
      onClick={(e) => {
        // The Mac app does not navigate away from itself: Slack opens in the browser.
        if (surface.host.platform !== 'desktop') return
        e.preventDefault()
        surface.openExternal(url)
      }}
    >
      <span className="text-muted-foreground flex-none">{I.file}</span>
      <span className="min-w-0 flex-1 truncate">{a.name}</span>
      <span className="text-muted-foreground flex-none">Slack</span>
      <span className="text-muted-foreground flex-none">{I.out}</span>
    </a>
  )
}

// `at`: when the message was recorded, for a person's Slack file (SlackFileChip).
// The images on a row of their own, at one height, and the other files under them.
export function MessageAttachments({ attachments, sending, at, className }: { attachments: ItemAttachment[]; sending: boolean; at?: string; className?: string }) {
  const draw = (a: ItemAttachment) =>
    a.external && at ? (
      <SlackFileChip key={a.id} a={{ ...a, external: a.external }} at={at} />
    ) : isImage(a) ? (
      <MessageImage key={a.id} a={a} sending={sending} />
    ) : (
      <MessageFile key={a.id} a={a} sending={sending} />
    )
  const images = attachments.filter((a) => isImage(a) && !(a.external && at))
  const files = attachments.filter((a) => !images.includes(a))
  return (
    <ImageGroup order={attachments.map((a) => a.id)}>
      <div className={cn('flex flex-col gap-1.5', className)} data-slot="message-attachments">
        {images.length > 0 && <div className="flex flex-wrap gap-1.5">{images.map(draw)}</div>}
        {files.length > 0 && <div className="flex flex-wrap gap-1.5">{files.map(draw)}</div>}
      </div>
    </ImageGroup>
  )
}

export function SessionScope({ sid, children }: { sid: string; children: ReactNode }) {
  return <SessionContext.Provider value={sid}>{children}</SessionContext.Provider>
}
