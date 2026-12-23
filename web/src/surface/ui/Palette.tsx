import { useEffect, useMemo, useRef, useState } from 'react'
import { ChatTextarea } from '@/components/chat-textarea'
import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useList, useS, useSurface } from '../hooks'
import type { Mark, ThreadView } from '../store/views'
import { DraftChips } from './Attachments'
import { useFileDrop } from './file-drop'
import { oneLayer } from './one-layer'
import { Mk } from './Mark'
import { PlacePicker } from './PlacePicker'

const NONE: string[] = []

interface Hit {
  id: string
  name: string
  mark: Mark
  // The top-level thread it is under.
  within?: string
}

// S11: a small start box over whatever is open. Files pasted or dropped on it
// are the start box's (draft `new`): one set of files waits for the next
// thread, whichever box starts it.
export function Palette() {
  const surface = useSurface()
  const on = useS((s) => s.palette)
  return (
    <Dialog open={on} onOpenChange={(open) => surface.setPalette(open)}>
      <DialogContent
        showCloseButton={false}
        className="top-[22vh] translate-y-0 gap-0 overflow-hidden rounded-xl p-0 sm:max-w-165"
        onEscapeKeyDown={oneLayer}
      >
        <DialogTitle className="sr-only">Start or go to</DialogTitle>
        <DialogDescription className="sr-only">
          Starts a thread, or goes to one
        </DialogDescription>
        {on && <Open />}
      </DialogContent>
    </Dialog>
  )
}

function Open() {
  const surface = useSurface()
  const list = useList()
  const text = useS((s) => s.drafts.pal ?? '')
  const place = useS((s) => s.palettePlace)
  const q = text.trim().toLowerCase()
  const [sel, setSel] = useState(-1)
  const [found, setFound] = useState<Hit[]>([])
  // The server's search failed: only what the list holds is shown.
  const [unsearched, setUnsearched] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const meta = useRef(false)
  const ids = useS((s) => s.draftAttachments.new ?? NONE)
  const held = useS((s) => s.attachments.some((a) => ids.includes(a.id)))
  const failed = useS((s) => s.attachments.some((a) => a.state === 'failed' && ids.includes(a.id)))
  const canAttach = useS((s) => s.canAttach !== false)
  const attach = (files: FileList | File[]) => {
    if (canAttach && files.length) surface.attach('new', [...files])
  }
  const drop = useFileDrop(canAttach, attach)
  useEffect(() => box.current?.querySelector('textarea')?.focus(), [])

  useEffect(() => {
    if (q.length < 2) return
    // A reply to an older query never replaces a newer one.
    let live = true
    const t = setTimeout(() => {
      surface.search(q).then(
        (rows) => {
          if (!live) return
          const hits: Hit[] = []
          const rowsNow = surface.get().rows
          for (const r of rows) {
            if (r.kind === 'session' && r.role !== 'track')
              hits.push({ id: r.id, name: r.title || 'New thread', mark: null })
            // A track found on an older server: the thread it became, if this page holds it.
            else if (r.kind === 'track')
              for (const t of rowsNow.session.values())
                if (t.wasTrack === r.id) hits.push({ id: t.id, name: t.title || r.name || 'New thread', mark: null })
          }
          setFound(hits)
          setUnsearched(false)
        },
        () => live && setUnsearched(true),
      )
    }, 200)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [surface, q])

  const hits = useMemo(() => {
    if (!q) return []
    const all: Hit[] = []
    const add = (t: ThreadView, within?: string) => {
      all.push({ id: t.id, name: t.title, mark: t.mark, within })
      for (const k of surface.under(t.id).open) add(k, within ?? t.title)
    }
    for (const t of [...list.things, ...list.loose, ...list.earlier, ...list.done]) add(t)
    const seen = new Set<string>()
    return [
      ...all.filter((h) => h.name.toLowerCase().includes(q)),
      ...(q.length < 2 ? [] : found),
    ]
      .filter((h) => !seen.has(h.id) && seen.add(h.id))
      .slice(0, 6)
  }, [surface, list, q, found])

  const close = () => surface.setPalette(false)
  const go = (h: Hit) => {
    surface.setDraft('pal', '')
    close()
    surface.openThread(h.id)
  }
  const start = (open: boolean) => {
    const input = text.trim()
    if ((!input && !held) || failed) {
      if (failed) surface.toast({ text: 'Remove the failed file to start', tone: 'error' })
      return
    }
    surface.setDraft('pal', '')
    const id = surface.start(input, { open, parent: place })
    const under = place && surface.get().rows.session.get(place)?.title
    close()
    if (!open)
      surface.toast({
        text: under ? `Started in ${under}` : 'Started',
        action: { label: 'Open', run: () => surface.openThread(id) },
      })
  }

  return (
    // The list is cmdk's; which row is picked stays here, so nothing is picked
    // until an arrow says so and Enter starts by default.
    <Command
      shouldFilter={false}
      value={hits[sel] ? hits[sel].id : ''}
      disablePointerSelection
      loop={false}
      className="rounded-none p-0"
    >
      <div
        ref={box}
        className={cn(drop.over && 'bg-accent/50')}
        data-dragging={drop.over || undefined}
        {...drop.handlers}
      >
        <ChatTextarea
          placeholder="What do you want done?"
          value={text}
          rows={2}
          onChange={(e) => {
            surface.setDraft('pal', e.target.value)
            setSel(-1)
          }}
          onKeyDown={(e) => {
            meta.current = e.metaKey || e.ctrlKey
            // The caret's keys stay the field's, not the list's.
            if (
              [
                'ArrowUp',
                'ArrowDown',
                'Home',
                'End',
                'PageUp',
                'PageDown',
              ].includes(e.key)
            )
              e.stopPropagation()
            if (e.key === 'ArrowDown' && hits.length) {
              e.preventDefault()
              setSel(Math.min(hits.length - 1, sel + 1))
            } else if (e.key === 'ArrowUp' && hits.length) {
              e.preventDefault()
              setSel(Math.max(-1, sel - 1))
            }
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files]
            if (!files.length || !canAttach) return
            e.preventDefault()
            attach(files)
          }}
          onSend={() => {
            if (!meta.current && hits[sel]) go(hits[sel])
            else start(meta.current)
          }}
          className="min-h-21 border-0 bg-transparent px-4 pt-4 pb-2 text-lg shadow-none focus-visible:ring-0 md:text-lg dark:bg-transparent"
        />
        <div className="px-2.5 pb-2 empty:hidden">
          <DraftChips draftKey="new" ids={ids} />
        </div>
      </div>
      {hits.length > 0 && (
        <CommandList className="border-t px-2 py-1">
          <CommandGroup heading="Or go to">
            {hits.map((h) => (
              <CommandItem
                key={h.id}
                value={h.id}
                onSelect={() => go(h)}
              >
                <Mk mark={h.mark} />
                <span className="min-w-0 flex-1 truncate">{h.name}</span>
                {h.within && (
                  <span className="text-faint text-xs">{h.within}</span>
                )}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      )}
      <div className="text-muted-foreground flex items-center gap-4 border-t px-4 py-2 text-xs">
        <span className="-ml-2 min-w-0">
          <PlacePicker
            value={place}
            onChange={surface.setPalettePlace}
            onPicked={() => box.current?.querySelector('textarea')?.focus()}
          />
        </span>
        {unsearched && q.length >= 2 && (
          <span data-search-off="" className="min-w-0 truncate">Search is offline: only the list is shown</span>
        )}
        <span className="flex-1" />
        <span className="flex items-center gap-1 max-[700px]:hidden">
          <Kbd>↩</Kbd>start
        </span>
        <span className="flex items-center gap-1 whitespace-nowrap max-[700px]:hidden">
          <Kbd>⌘↩</Kbd>start and open
        </span>
      </div>
    </Command>
  )
}
