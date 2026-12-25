import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChatTextarea } from '@/components/chat-textarea'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { DraftChips } from './Attachments'
import { useFileDrop } from './file-drop'
import { FoundList, Option } from './Found'
import { I } from './icons'
import { oneLayer } from './one-layer'
import { useFound, type Hit } from './use-found'

const NONE: string[] = []
const START = 'start'

// S11, work 193: one small box over whatever is open, to find a thread or start one. Files pasted or dropped on it
// are the start box's (draft `new`): one set of files waits for the next
// thread, whichever box starts it.
export function Palette() {
  const surface = useSurface()
  const on = useS((s) => s.palette)
  return (
    <Dialog open={on} onOpenChange={(open) => surface.setPalette(open)}>
      <DialogContent
        showCloseButton={false}
        className="top-[16vh] translate-y-0 gap-0 overflow-hidden rounded-xl p-0 max-[700px]:inset-0 max-[700px]:h-dvh max-[700px]:max-w-none max-[700px]:translate-x-0 max-[700px]:rounded-none max-[700px]:border-0 sm:max-w-165"
        onEscapeKeyDown={oneLayer}
      >
        <DialogTitle className="sr-only">Search or start</DialogTitle>
        <DialogDescription className="sr-only">
          Finds threads and what they made, or starts a thread
        </DialogDescription>
        {on && <Open />}
        <Button
          variant="ghost"
          size="icon-sm"
          data-phone-only=""
          className="text-muted-foreground absolute top-2 right-2 size-11"
          aria-label="Close"
          onClick={() => surface.setPalette(false)}
        >
          {I.close}
        </Button>
      </DialogContent>
    </Dialog>
  )
}

// More than a few words, or a file, is something to do, not something to find.
const FEW = 10
const isTask = (text: string, held: boolean) => held || text.trim().includes('\n') || text.trim().split(/\s+/).length > FEW

function Open() {
  const surface = useSurface()
  const listId = useId()
  const text = useS((s) => s.drafts.pal ?? '')
  // The row an arrow went to, by id, so it stays picked when the server's come in among them.
  const [picked, setPicked] = useState<string | null>(null)
  // Enter came before the server's answer: what it means is known then.
  const [waiting, setWaiting] = useState(false)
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

  const task = isTask(text, held)
  const found = useFound(task ? '' : text)
  const hits = useMemo<Hit[]>(() => [...found.threads, ...found.made], [found])
  const any = text.trim() !== '' || held
  // Enter opens the best hit; with none it starts a thread. The row it takes is marked.
  const order = [...hits.map((h) => h.id), ...(any ? [START] : [])]
  const sel = picked && order.includes(picked) ? picked : (order[0] ?? null)

  const close = () => surface.setPalette(false)
  const go = (h: Hit) => {
    surface.setDraft('pal', '')
    close()
    if (h.kind === 'thread') surface.openThread(h.id)
    else surface.openResult(h.result)
  }
  const start = (open: boolean) => {
    const input = text.trim()
    if ((!input && !held) || failed) {
      if (failed) surface.toast({ text: 'Remove the failed file to start', tone: 'error' })
      return
    }
    surface.start(input, { open, draftKey: 'pal' })
    close()
    if (!open) surface.toast({ text: 'Started' })
  }
  const enter = () => {
    const hit = hits.find((h) => h.id === sel)
    if (hit) go(hit)
    else if (!found.settled && picked !== START) setWaiting(true)
    else start(false)
  }
  useEffect(() => {
    if (!waiting) return
    if (hits.length) go(hits[0])
    else if (found.settled) start(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, found.settled, hits])

  const name = `“${text.trim().replace(/\s+/g, ' ')}”`
  const count = hits.length ? `${hits.length} found` : !task && any && found.settled ? 'Nothing found' : ''
  return (
    <div className="bg-popover text-popover-foreground flex size-full flex-col overflow-hidden max-[700px]:min-h-0">
      <div
        ref={box}
        className={cn('relative', drop.over && 'bg-accent/50')}
        data-dragging={drop.over || undefined}
        {...drop.handlers}
      >
        {/* On the column of the rows' marks, as the text is on theirs. */}
        <span className="text-muted-foreground pointer-events-none absolute top-5 left-4 flex size-3.5 items-center justify-center" aria-hidden>
          {I.search}
        </span>
        <ChatTextarea
          placeholder="Search, or say what you want done"
          value={text}
          role="combobox"
          aria-label="Search or start"
          aria-autocomplete="list"
          aria-expanded={any}
          aria-controls={any ? listId : undefined}
          aria-activedescendant={sel ? `${listId}-${sel}` : undefined}
          onChange={(e) => {
            surface.setDraft('pal', e.target.value)
            setPicked(null)
            setWaiting(false)
          }}
          onKeyDown={(e) => {
            meta.current = e.metaKey || e.ctrlKey
            // With nothing to go through, the arrows stay the caret's.
            if (!hits.length || !sel || e.nativeEvent.isComposing) return
            const by = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
            if (!by) return
            e.preventDefault()
            setPicked(order[Math.min(order.length - 1, Math.max(0, order.indexOf(sel) + by))])
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files]
            if (!files.length || !canAttach) return
            e.preventDefault()
            attach(files)
          }}
          onSend={() => (meta.current ? start(true) : enter())}
          className="min-h-14 border-0 bg-transparent py-3.5 pr-4 pl-10 text-lg shadow-none focus-visible:ring-0 max-[700px]:pr-14 md:text-lg dark:bg-transparent"
        />
        <div className="px-2.5 pb-2 empty:hidden">
          <DraftChips draftKey="new" ids={ids} />
        </div>
      </div>
      {any && (
        <div id={listId} role="listbox" aria-label="Found" className="flex min-h-0 flex-col border-t">
          {hits.length > 0 && (
            <div className="max-h-[min(26.5rem,52vh)] min-h-0 [scrollbar-width:thin] overflow-y-auto px-2 max-[700px]:max-h-none">
              <FoundList id={listId} found={found} sel={sel} onPick={go} />
            </div>
          )}
          {/* On a phone it is first: the keyboard covers the end of the list. */}
          <div className={cn('px-2 py-1', hits.length > 0 && 'border-t max-[700px]:order-first max-[700px]:border-t-0 max-[700px]:border-b')}>
            <Option id={`${listId}-${START}`} on={sel === START} onPick={() => start(false)} aside={<Kbd className="max-[700px]:hidden">⌘↩</Kbd>}>
              <span className="text-muted-foreground flex size-3.5 flex-none items-center justify-center">{I.plus}</span>
              <span className="min-w-0 truncate">
                Start a thread {text.trim() && <span className="text-muted-foreground">{name}</span>}
              </span>
            </Option>
          </div>
        </div>
      )}
      <div className="text-muted-foreground flex items-center gap-4 border-t px-4 py-2 text-xs max-[700px]:mt-auto max-[700px]:pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <span className="min-w-0 truncate">
          {found.unsearched
            ? 'Search could not reach the server: only what the list holds is shown.'
            : waiting
              ? 'Looking…'
              : any && !task && !hits.length && found.settled
                ? 'No thread or result by that name.'
                : 'Finds threads and what they made, by name.'}
        </span>
        <span className="sr-only" role="status">
          {count}
        </span>
        <span className="flex-1" />
        <span className="flex flex-none items-center gap-1 max-[700px]:hidden">
          <Kbd>↩</Kbd>
          {hits.some((h) => h.id === sel) ? 'open' : 'start'}
        </span>
        <span className="flex flex-none items-center gap-1 max-[700px]:hidden">
          <Kbd>⌘↩</Kbd>start and open
        </span>
      </div>
    </div>
  )
}
