import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEventHandler, type ReactNode, type RefObject } from 'react'
import { Dialog as DialogPrimitive } from 'radix-ui'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import type { ItemAttachment } from '../store/transcript'
import { formatBytes, imageBox, type ImageSize, isImage, seenImages, SessionContext } from './attachment-rules'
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
  // Not every image is one the browser can draw (HEIC).
  const [undrawable, setUndrawable] = useState(false)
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
      {url && !undrawable ? (
        <img src={url} alt="" className="size-6 flex-none rounded object-cover" onError={() => setUndrawable(true)} />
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
        className="-mr-0.5 flex-none"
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
export function AttachButton({ onFiles, className, onMouseDown, icon }: {
  onFiles: (files: FileList | null) => void
  // In place of the paperclip: a phone's plus (mock 3).
  icon?: ReactNode
  className?: string
  onMouseDown?: MouseEventHandler
}) {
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
        <Button variant="ghost" size="icon-sm" className={className} aria-label="Attach files" onMouseDown={onMouseDown} onClick={() => input.current?.click()}>
          {icon ?? I.attach}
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

// An image is drawn in its own shape (imageBox). The hairline is laid over the
// picture, so a white screenshot has an edge on a white page.
const FRAME =
  "relative block overflow-hidden rounded-xl bg-muted/60 after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/8 after:content-[''] dark:after:ring-white/10"
const FIT = { cover: 'object-cover', top: 'object-cover object-top', whole: 'object-scale-down' } as const

// The width in pixels, not a share of the message's: the message is as wide as its content asks.
const boxStyle = ({ width, height }: { width: number; height: number }) => ({ width, maxWidth: '100%', aspectRatio: `${width} / ${height}` })

const WAITING = 'text-muted-foreground flex flex-col items-center justify-center gap-1.5 px-3 text-xs'

function Waiting({ name }: { name: string }) {
  return (
    <>
      <span className="opacity-60">{I.image}</span>
      <span className="max-w-full truncate">{name}</span>
    </>
  )
}

// What stands where an image will be: its frame, quiet, with the file's name.
export function ImagePlaceholder({ id, name, size, busy, tone, title, children }: { id?: string; name: string; size: ImageSize; busy?: boolean; tone?: 'failed'; title?: string; children?: ReactNode }) {
  return (
    <span
      className={cn(FRAME, WAITING, busy && 'animate-pulse motion-reduce:animate-none', tone === 'failed' && 'text-destructive after:ring-destructive/40 dark:after:ring-destructive/40')}
      style={boxStyle(imageBox(size, (id && seenImages.get(id)) || null))}
      title={title ?? name}
      data-slot="image-placeholder"
    >
      <Waiting name={name} />
      {children}
    </span>
  )
}

// The images of one message, so the viewer can step from one to the next.
type Shown = { a: ItemAttachment; url: string; alt: string | null; thumb: RefObject<HTMLButtonElement | null>; retry: () => void }
type Group = { put: (id: string, shown: Shown | null) => void; open: (id: string) => void }
const GroupContext = createContext<Group | null>(null)

export function ImageGroup({ order, children }: { order: string[]; children: ReactNode }) {
  const [shown, setShown] = useState<Record<string, Shown>>({})
  // The image in the viewer stays while the viewer fades out.
  const [at, setAt] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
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
      open: (id) => {
        setAt(id)
        setOpen(true)
      },
    }),
    [],
  )
  const items = order.map((id) => shown[id]).filter((s): s is Shown => !!s)
  const index = items.findIndex((s) => s.a.id === at)
  return (
    <GroupContext.Provider value={group}>
      {children}
      {index >= 0 && <Viewer open={open} items={items} index={index} onIndex={(i) => setAt(items[i].a.id)} onClose={() => setOpen(false)} />}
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
  const thumb = useRef<HTMLButtonElement>(null)
  // The file, when it was attached in this page: taken once and shown from
  // then on, so the picture does not change when the message is accepted.
  const [blob] = useState(() => surface.attachmentBlob(a.id))
  const local = useLocalUrl(blob)
  const [seen, setSeen] = useState(() => seenImages.get(a.id) ?? null)
  // Else the server's, once it has the message.
  const [signed, setSigned] = useState<string | null>(blob ? null : (seen?.url ?? null))
  // A signed URL ends after a few minutes, which one scrolled to late may have
  // passed: it is asked for once more, and then the image is a file to download.
  const [tries, setTries] = useState(0)
  const retry = useCallback(() => setTries((n) => n + 1), [])
  const failed = tries > (blob ? 0 : 1)
  const ask = !blob && !sending && !failed
  useEffect(() => {
    if (!ask) return
    let gone = false
    surface.client.attachmentUrl(sid, a.id).then(
      (url) => void (gone || setSigned(url)),
      () => void (gone || retry()),
    )
    return () => {
      gone = true
    }
  }, [surface, ask, sid, a.id, tries, retry])
  const url = failed ? null : (local ?? signed)
  const label = alt ?? a.name
  useEffect(() => {
    group.put(a.id, url ? { a, url, alt: alt ?? null, thumb, retry } : null)
  }, [group, a, url, alt, retry])
  useEffect(() => () => group.put(a.id, null), [group, a.id])
  if (failed) return <MessageFile a={a} sending={sending} />
  const uploading = sending && a.upload !== 'ready' && a.upload !== 'failed'
  if (!url)
    return (
      <ImagePlaceholder id={a.id} name={a.name} size={size} busy={ask}>
        {uploading && <Progress a={a} />}
      </ImagePlaceholder>
    )
  const box = imageBox(size, seen)
  return (
    <Pressable
      ref={thumb}
      type="button"
      className={cn(FRAME, 'group cursor-zoom-in outline-none focus-visible:focus-ring')}
      style={boxStyle(box)}
      title={a.name}
      aria-label={`Open ${label}`}
      onClick={() => group.open(a.id)}
    >
      {!seen && (
        <span className={cn(WAITING, 'absolute inset-0')} aria-hidden>
          <Waiting name={a.name} />
        </span>
      )}
      <img
        // A second try at the same URL is a new request.
        key={tries}
        src={url}
        alt={label}
        loading="lazy"
        decoding="async"
        className={cn(
          'relative size-full transition-[opacity,filter] duration-200 group-hover:brightness-[0.94] motion-reduce:transition-none',
          FIT[box.fit],
          !seen && 'opacity-0',
        )}
        onLoad={(e) => {
          // One with no size of its own (an SVG) is drawn as the 4:3 box.
          const { naturalWidth: w, naturalHeight: h } = e.currentTarget
          // The URL of a file this page holds ends with this element; its shape does not.
          const now = { w: w || 400, h: h || 300, url: blob ? null : url }
          seenImages.set(a.id, now)
          setSeen(now)
        }}
        onError={retry}
      />
      {uploading && <Progress a={a} />}
    </Pressable>
  )
}

// The white ring alone: Pressable's own is the page's color, for the page's ground.
const CHROME =
  'text-white/80 hover:text-white hover:bg-white/10 flex size-9 flex-none items-center justify-center rounded-full transition-colors outline-none! focus-visible:ring-2 focus-visible:ring-white/70'
const STEP = cn(CHROME, 'absolute top-1/2 size-10 -translate-y-1/2 bg-black/60 ring-1 ring-white/15 hover:bg-black/80 max-sm:top-auto max-sm:bottom-3 max-sm:translate-y-0')
const FADE = 'data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 fixed inset-0 z-overlay duration-150 motion-reduce:animate-none'

// The image full size, over a dark page: its name and size, a download, and
// the message's other images a step away (the arrows, the arrow keys, a swipe).
function Viewer({ open, items, index, onIndex, onClose }: { open: boolean; items: Shown[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const item = items[index]
  const { a, alt } = item
  const { busy, download } = useDownload(a)
  // Which image is at its actual size, and which can be: one drawn smaller than it is.
  const [zoomed, setZoomed] = useState<string | null>(null)
  const [larger, setLarger] = useState<string | null>(null)
  const zoom = zoomed === a.id
  const many = items.length > 1
  const step = (d: number) => {
    setZoomed(null)
    onIndex((index + d + items.length) % items.length)
  }
  const close = () => {
    setZoomed(null)
    onClose()
  }
  return (
    <DialogPrimitive.Root open={open} onOpenChange={(o) => o || close()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={cn(FADE, 'bg-black/85 backdrop-blur-sm')} />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          // The Mac app's top bars, under this, drag the window: nothing here does.
          className={cn(FADE, 'flex flex-col pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] outline-none [-webkit-app-region:no-drag]')}
          data-slot="image-viewer"
          onOpenAutoFocus={(e) => {
            // The viewer itself, so no button is ringed before a key is pressed.
            e.preventDefault()
            ;(e.currentTarget as HTMLElement).focus()
          }}
          onCloseAutoFocus={(e) => {
            // Back to the picture last looked at, where the reader was.
            e.preventDefault()
            item.thumb.current?.focus({ preventScroll: true })
          }}
          onKeyDown={(e) => {
            // The page's own keys do not act under the viewer.
            e.stopPropagation()
            if (!many || e.metaKey || e.ctrlKey || e.altKey) return
            if (e.key === 'ArrowLeft') step(-1)
            else if (e.key === 'ArrowRight') step(1)
            else return
            e.preventDefault()
          }}
        >
          <div className="flex h-14 flex-none items-center gap-3 pr-3 pl-5 text-white">
            <DialogPrimitive.Title className="min-w-0 truncate text-sm font-medium" title={a.name}>
              {a.name}
            </DialogPrimitive.Title>
            <span className="flex-none text-xs text-white/60 tabular-nums" aria-live="polite">
              {[formatBytes(a.bytes), many && `${index + 1} of ${items.length}`].filter(Boolean).join(' · ')}
            </span>
            <div className="ml-auto flex flex-none items-center gap-1">
              {(zoom || larger === a.id) && (
                <Pressable className={CHROME} aria-label={zoom ? 'Fit to window' : 'Actual size'} title={zoom ? 'Fit to window' : 'Actual size'} onClick={() => setZoomed(zoom ? null : a.id)}>
                  {zoom ? I.zoomOut : I.zoomIn}
                </Pressable>
              )}
              <Pressable className={cn(CHROME, 'disabled:opacity-50')} aria-label={`Download ${a.name}`} title="Download" disabled={busy} onClick={() => void download()}>
                {I.downloadLg}
              </Pressable>
              <DialogPrimitive.Close className={CHROME} aria-label="Close" title="Close">
                {I.closeLg}
              </DialogPrimitive.Close>
            </div>
          </div>
          <div className="relative flex min-h-0 flex-1">
            <ImageStage
              key={a.id}
              src={item.url}
              alt={alt ?? a.name}
              className={cn('px-4 pb-6', many && 'max-sm:pb-16 sm:px-20')}
              imgClassName="rounded-lg shadow-modal"
              zoom={zoom}
              onZoom={(z) => setZoomed(z ? a.id : null)}
              onLarger={(l) => setLarger(l ? a.id : null)}
              onError={item.retry}
              onStep={many ? step : undefined}
              onClose={close}
            />
            {many && (
              <>
                <Pressable className={cn(STEP, 'left-3')} aria-label="Previous image" onClick={() => step(-1)}>
                  {I.prev}
                </Pressable>
                <Pressable className={cn(STEP, 'right-3')} aria-label="Next image" onClick={() => step(1)}>
                  {I.next}
                </Pressable>
              </>
            )}
          </div>
          {alt && alt !== a.name && <p className="mx-auto line-clamp-3 max-w-180 flex-none px-6 pb-5 text-center text-xs text-pretty text-white/70">{alt}</p>}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

// One image, in the viewer or opened as a result: whole, or at its actual size and scrolled or dragged.
// A click on it goes between the two, at the point clicked; one beside it closes, where there is something to close.
// `className` and `imgClassName`: of the box and the picture while it is whole.
export function ImageStage({ src, alt, className, imgClassName, zoom, onZoom, onLarger, onError, onStep, onClose }: {
  src: string
  alt: string
  className?: string
  imgClassName?: string
  zoom: boolean
  onZoom: (z: boolean) => void
  onLarger: (l: boolean) => void
  onError?: () => void
  onStep?: (d: number) => void
  onClose?: () => void
}) {
  const area = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  // Where in the image to look once it is at its actual size: 0 to 1 each way.
  const look = useRef({ x: 0.5, y: 0 })
  const press = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null)
  const touch = useRef<{ x: number; y: number } | null>(null)
  const [larger, setLarger] = useState(false)

  const measure = useCallback(() => {
    const i = img.current
    if (!i || zoom || !i.naturalWidth) return
    const l = i.naturalWidth > i.clientWidth * 1.1
    setLarger(l)
    onLarger(l)
  }, [zoom, onLarger])
  // The window, or the panes beside it, may change its room.
  useEffect(() => {
    if (!img.current) return
    const sizes = new ResizeObserver(measure)
    sizes.observe(img.current)
    return () => sizes.disconnect()
  }, [measure])
  useLayoutEffect(() => {
    const el = area.current
    if (!zoom || !el) return
    el.scrollLeft = look.current.x * el.scrollWidth - el.clientWidth / 2
    el.scrollTop = look.current.y * el.scrollHeight - el.clientHeight / 2
    // The keys that scroll then scroll the image.
    el.focus({ preventScroll: true })
    look.current = { x: 0.5, y: 0 }
  }, [zoom])

  return (
    // The keyboard has the header's buttons and Escape for both.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      ref={area}
      tabIndex={-1}
      data-slot="image-stage"
      className={cn(
        'flex min-w-0 flex-1 outline-none',
        zoom ? 'cursor-grab overflow-auto overscroll-contain active:cursor-grabbing' : cn('touch-pinch-zoom items-center justify-center overflow-hidden', className),
      )}
      onClick={(e) => {
        if (press.current?.moved) return
        if (e.target !== img.current) return onClose?.()
        if (zoom) return onZoom(false)
        if (!larger) return
        const r = img.current.getBoundingClientRect()
        look.current = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }
        onZoom(true)
      }}
      // Space scrolls the image; to the page it would close the result (keys.ts).
      onKeyDown={(e) => zoom && e.key === ' ' && e.stopPropagation()}
      onPointerDown={(e) => {
        const el = e.currentTarget
        press.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false }
      }}
      onPointerMove={(e) => {
        const p = press.current
        // A finger scrolls by itself.
        if (!zoom || !p || e.pointerType !== 'mouse' || !(e.buttons & 1)) return
        const dx = e.clientX - p.x
        const dy = e.clientY - p.y
        if (Math.abs(dx) + Math.abs(dy) > 4) p.moved = true
        if (!p.moved) return
        e.currentTarget.scrollLeft = p.left - dx
        e.currentTarget.scrollTop = p.top - dy
      }}
      onTouchStart={(e) => {
        touch.current = zoom || e.touches.length > 1 ? null : { x: e.touches[0].clientX, y: e.touches[0].clientY }
      }}
      onTouchEnd={(e) => {
        const from = touch.current
        touch.current = null
        // While the page itself is pinched larger, a finger moves the page.
        if (!from || (window.visualViewport?.scale ?? 1) > 1.01) return
        const dx = e.changedTouches[0].clientX - from.x
        const dy = e.changedTouches[0].clientY - from.y
        if (onStep && Math.abs(dx) > 48 && Math.abs(dx) > 1.5 * Math.abs(dy)) onStep(dx < 0 ? 1 : -1)
        else if (dy > 96 && dy > 1.5 * Math.abs(dx)) onClose?.()
      }}
    >
      <img
        ref={img}
        src={src}
        alt={alt}
        draggable={false}
        onLoad={measure}
        onError={onError}
        // The page's own ground behind it: one drawn for a page, with nothing behind its text, can be read.
        className={cn(
          'animate-in fade-in-0 bg-background duration-150 motion-reduce:animate-none',
          zoom ? 'm-auto max-w-none flex-none' : cn('max-h-full max-w-full object-contain', imgClassName, larger && 'cursor-zoom-in'),
        )}
      />
    </div>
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
      if (surface.host.platform !== 'web') surface.openExternal(url)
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
    <Pressable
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
    </Pressable>
  )
}

// A person's Slack file (design 022 5.3): a chip that opens it in Slack until the store's row is readable, then the
// file itself. One the agent did not take the turn of never gets a row, and stays a link; so does one that failed.
// `at`: when its message was recorded; a row not seen within the hour after it is not looked for again (use-row.ts).
export function SlackFileChip({ a, at, size }: { a: ItemAttachment & { external: { url: string } }; at: string; size?: ImageSize }) {
  const surface = useSurface()
  const sid = useContext(SessionContext)
  const { row, now } = useRow(sid, a.id, at, true)
  if (fileView(row, at, now).state === 'shown') return isImage(a) ? <MessageImage a={a} sending={false} size={size} /> : <MessageFile a={a} sending={false} />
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
        if (surface.host.platform === 'web') return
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
// The images on a row of their own, at one height, and the other files under them. A picture that is the only one is drawn larger.
export function MessageAttachments({ attachments, sending, at, className }: { attachments: ItemAttachment[]; sending: boolean; at?: string; className?: string }) {
  const size = attachments.filter(isImage).length === 1 ? 'lone' : 'thumb'
  const draw = (a: ItemAttachment) =>
    a.external && at ? (
      <SlackFileChip key={a.id} a={{ ...a, external: a.external }} at={at} size={size} />
    ) : isImage(a) ? (
      <MessageImage key={a.id} a={a} sending={sending} size={size} />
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
