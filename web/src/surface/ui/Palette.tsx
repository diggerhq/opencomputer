import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { THREAD_DEPTH_MAX, type SettingsPatch } from '@opencomputer/sdk/computer'
import { ChatTextarea } from '@/components/chat-textarea'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { useS, useSurface, useThread } from '../hooks'
import { usePhone } from '../phone/use-phone'
import { AttachButton, DraftChips } from './Attachments'
import { useFileDrop } from './file-drop'
import { FoundList, Option } from './Found'
import { I } from './icons'
import { oneLayer } from './one-layer'
import { SettingsPickers } from './SettingsPickers'
import { StartVisibility } from './StartVisibility'
import { useFound, type Hit } from './use-found'

const NONE: string[] = []
const START = 'start'
const UNDER = 'under'

// S11, work 193: one small box over whatever is open, to find a thread or start one. Files pasted or dropped on it
// are the start box's (draft `new`): one set of files waits for the next thread, whichever box starts it.
export function Palette() {
  const surface = useSurface()
  // On a phone it is a place, so that back puts it away.
  const on = useS((s) => s.palette || s.loc.pane === 'search')
  return (
    <Dialog open={on} onOpenChange={(open) => surface.setPalette(open)}>
      <DialogContent
        showCloseButton={false}
        className="top-[16vh] translate-y-0 gap-0 overflow-hidden rounded-xl p-0 phone:inset-0 phone:h-dvh phone:pt-[env(safe-area-inset-top)] phone:max-w-none phone:translate-x-0 phone:rounded-none phone:border-0 sm:max-w-165"
        onEscapeKeyDown={oneLayer}
      >
        <DialogTitle className="sr-only">Search or start</DialogTitle>
        <DialogDescription className="sr-only">
          Finds threads and what they made, or starts a thread
        </DialogDescription>
        {on && <Open />}
        <Button
          variant="ghost"
          size="icon-touch"
          className="wide:hidden absolute top-[calc(env(safe-area-inset-top)+0.625rem)] right-2.5"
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
  const phone = usePhone()
  const text = useS((s) => s.drafts.pal ?? '')
  // The row an arrow went to, by id, so it stays picked when the server's come in among them.
  const [picked, setPicked] = useState<string | null>(null)
  // Enter came before the server's answer: what it means is known then.
  const [waiting, setWaiting] = useState(false)
  // What the thread starts with, as home's box has it.
  const [settings, setSettings] = useState<SettingsPatch>({})
  const box = useRef<HTMLDivElement>(null)
  const meta = useRef(false)
  const ids = useS((s) => s.draftAttachments.new ?? NONE)
  const held = useS((s) => s.attachments.some((a) => ids.includes(a.id)))
  const failed = useS((s) => s.attachments.some((a) => a.state === 'failed' && ids.includes(a.id)))
  const canAttach = useS((s) => s.canAttach !== false)
  // The thread that is open behind, when one may start under it.
  const at = useThread(useS((s) => s.loc.thread))
  const own = useS((s) => !!at && s.rows.session.get(at.id)?.owner.id === s.me)
  const behind = at && own && at.depth < THREAD_DEPTH_MAX ? at : null
  const attach = (files: FileList | File[] | null) => {
    if (canAttach && files?.length) surface.attach('new', [...files])
  }
  const drop = useFileDrop(canAttach, attach)
  const focus = () => box.current?.querySelector('textarea')?.focus()
  useEffect(focus, [])

  const task = isTask(text, held)
  const found = useFound(task ? '' : text)
  const hits = useMemo<Hit[]>(() => [...found.threads, ...found.made], [found])
  const any = text.trim() !== '' || held
  // Enter opens the best hit; with none it starts a thread. The row it takes is marked, and only when that one
  // starts a thread does the box show where and with what.
  const starting = any && (task || picked === START || picked === UNDER || (!hits.length && found.settled))
  const starts = any ? [START, ...(starting && behind ? [UNDER] : [])] : []
  const order = [...hits.map((h) => h.id), ...starts]
  const sel = picked && order.includes(picked) ? picked : (order[0] ?? null)

  const close = () => surface.setPalette(false)
  const go = (h: Hit) => {
    surface.setDraft('pal', '')
    if (h.kind === 'thread') surface.openThread(h.id)
    else surface.openResult(h.result)
    close()
  }
  const start = (open: boolean, under = sel === UNDER) => {
    const input = text.trim()
    if ((!input && !held) || failed) {
      if (failed) surface.toast({ text: 'Remove the failed file to start', tone: 'error' })
      return
    }
    const id = surface.start(input, { open, draftKey: 'pal', parent: under ? behind?.id : null, settings })
    close()
    if (!open) surface.toast({ text: 'Started', action: { label: 'Open', run: () => surface.openThread(id) } })
  }
  const enter = () => {
    const hit = hits.find((h) => h.id === sel)
    if (hit) go(hit)
    else if (!found.settled && !starting) setWaiting(true)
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
  const tools = (
    <>
      {canAttach && (
        <AttachButton
          onFiles={(files) => {
            attach(files)
            focus()
          }}
        />
      )}
      <SettingsPickers
        value={settings}
        onChange={(p) => setSettings({ ...settings, ...p })}
        // Back to the words, so Enter starts.
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          focus()
        }}
      />
      {/* Under the open thread, it takes that thread's access. */}
      {sel !== UNDER && <StartVisibility />}
    </>
  )
  return (
    <div className="bg-popover text-popover-foreground flex size-full flex-col overflow-hidden phone:min-h-0">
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
          placeholder={phone ? 'Search or start a thread' : 'Search, or say what you want done'}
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
            if (order.length < 2 || !sel || e.nativeEvent.isComposing) return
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
          className="min-h-16 border-0 bg-transparent py-4.5 pr-5 pl-12 text-lg shadow-none focus-visible:ring-0 phone:pr-16 md:text-lg dark:bg-transparent"
        />
        <div className="pr-5 pb-4 pl-10.5 empty:hidden">
          <DraftChips draftKey="new" ids={ids} />
        </div>
      </div>
      {any && (
        <div className="flex min-h-0 flex-col border-t">
          {/* The rows that start hold buttons, which a listbox may not: it owns the options in them. */}
          <div
            id={listId}
            role="listbox"
            aria-label="Found"
            aria-owns={starts.map((s) => `${listId}-${s}`).join(' ')}
            className="contents"
          >
            {hits.length > 0 && (
              // The rows fade into the space around them, so nothing has to be ruled off.
              <div className="max-h-[min(28rem,52vh)] min-h-0 scroll-py-2 [scrollbar-width:thin] overflow-y-auto [mask-image:linear-gradient(transparent,black_0.5rem,black_calc(100%-0.5rem),transparent)] p-2 phone:max-h-none phone:pb-[max(0.5rem,env(safe-area-inset-bottom))]">
                <FoundList id={listId} found={found} sel={sel} onPick={go} />
              </div>
            )}
          </div>
          {/* On a phone it is first: the keyboard covers the end of the list. */}
          <div className={cn('p-2', hits.length > 0 && 'pt-0 phone:order-first phone:pt-2 phone:pb-0')}>
            {note && <p aria-hidden className="text-muted-foreground flex min-h-10 items-center pr-3 pl-10 text-sm">{note}</p>}
            <Start
              id={`${listId}-${START}`}
              on={sel === START}
              mark={I.plus}
              hint={!starting}
              onPick={() => start(false, false)}
              tools={starting && tools}
            >
              {/* A task is read in the field: it is not said twice. */}
              Start a thread {text.trim() && !task && <span className="text-muted-foreground">{name}</span>}
            </Start>
            {starting && behind && (
              <Start id={`${listId}-${UNDER}`} on={sel === UNDER} mark={I.move} onPick={() => start(false, true)} tools={tools}>
                Start under {behind.title || 'this thread'}
              </Start>
            )}
          </div>
        </div>
      )}
      <span className="sr-only" role="status">
        {note ?? (hits.length ? `${hits.length} found` : '')}
      </span>
    </div>
  )
}

// A row that starts a thread. The one Enter takes holds what it starts with, at its end; on a phone, under it.
function Start({
  id,
  on,
  mark,
  hint,
  onPick,
  tools,
  children,
}: {
  id: string
  on: boolean
  mark: ReactNode
  hint?: boolean
  onPick: () => void
  tools: ReactNode
  children: ReactNode
}) {
  const open = on && tools
  return (
    <div className={cn('relative flex items-center rounded-lg phone:flex-wrap', open && 'bg-row-selected')}>
      <Option
        id={id}
        on={on}
        onPick={onPick}
        mark={mark}
        className={cn('min-w-0 flex-1', open && 'bg-transparent phone:basis-full')}
        aside={hint && <span className="phone:hidden">⌘↩</span>}
      >
        <span className="min-w-0 truncate">{children}</span>
      </Option>
      {open && <div className="flex flex-none items-center gap-1 pr-1.5 phone:pb-2 phone:pl-8">{tools}</div>}
    </div>
  )
}
