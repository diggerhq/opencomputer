import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChatTextarea } from '@/components/chat-textarea'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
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
          className="text-muted-foreground absolute top-2.5 right-2.5 size-11"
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
  // Said only when the rows do not say it.
  const note = found.unsearched
    ? 'Search could not reach the server: only what the list holds is shown.'
    : waiting
      ? 'Looking…'
      : any && !task && !hits.length && found.settled
        ? 'No thread or result by that name.'
        : null
  return (
    <div className="bg-popover text-popover-foreground flex size-full flex-col overflow-hidden max-[700px]:min-h-0">
      <div
        ref={box}
        className={cn('relative', drop.over && 'bg-accent/50')}
        data-dragging={drop.over || undefined}
        {...drop.handlers}
      >
        {/* On the column of the rows' marks, as the text is on theirs. */}
        <span className="text-muted-foreground pointer-events-none absolute top-6 left-5 flex [&_svg]:size-4" aria-hidden>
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
          className="min-h-16 border-0 bg-transparent py-4.5 pr-5 pl-12 text-lg shadow-none focus-visible:ring-0 max-[700px]:pr-16 md:text-lg dark:bg-transparent"
        />
        <div className="pr-5 pb-4 pl-10.5 empty:hidden">
          <DraftChips draftKey="new" ids={ids} />
        </div>
      </div>
      {any && (
        <div id={listId} role="listbox" aria-label="Found" className="flex min-h-0 flex-col border-t">
          {hits.length > 0 && (
            // The rows fade into the space around them, so nothing has to be ruled off.
            <div className="max-h-[min(28rem,52vh)] min-h-0 scroll-py-2 [scrollbar-width:thin] overflow-y-auto [mask-image:linear-gradient(transparent,black_0.5rem,black_calc(100%-0.5rem),transparent)] p-2 max-[700px]:max-h-none max-[700px]:pb-[max(0.5rem,env(safe-area-inset-bottom))]">
              <FoundList id={listId} found={found} sel={sel} onPick={go} />
            </div>
          )}
          {/* On a phone it is first: the keyboard covers the end of the list. */}
          <div className={cn('p-2', hits.length > 0 && 'pt-0 max-[700px]:order-first max-[700px]:pt-2 max-[700px]:pb-0')}>
            {note && <p aria-hidden className="text-muted-foreground flex min-h-10 items-center pr-3 pl-10 text-sm">{note}</p>}
            <Option
              id={`${listId}-${START}`}
              on={sel === START}
              onPick={() => start(false)}
              mark={I.plus}
              aside={<span className="max-[700px]:hidden">{sel === START ? '⌘↩ to open it too' : '⌘↩'}</span>}
            >
              <span className="min-w-0 truncate">
                {/* A task is read in the field: it is not said twice. */}
                Start a thread {text.trim() && !task && <span className="text-muted-foreground">{name}</span>}
              </span>
            </Option>
          </div>
        </div>
      )}
      <span className="sr-only" role="status">
        {note ?? (hits.length ? `${hits.length} found` : '')}
      </span>
    </div>
  )
}
