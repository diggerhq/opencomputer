import {
  memo,
  useMemo,
  useEffect,
  useContext,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react'
import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual'
import { ChevronRight } from 'lucide-react'
import { PaintMark } from '@/components/page-marks'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import {
  MarkdownLinkContext,
  type MarkdownLink,
} from '@/managed-agents/markdown-link'
import { useConversation, useS, useSurface } from '../hooks'
import { SessionContext } from './attachment-rules'
import {
  anchorKey,
  buildTranscript,
  formatDuration,
  type Entry,
  type Fix,
  type Item,
  type Step,
  type SubRow,
  takesBack,
} from '../store/transcript'
import { lookOf, seqOf, threadRef } from '../store/passage'
import { personTurns } from '../store/above'
import { routeView, sentFrom } from '../store/routes'
import { whenInWords } from '../store/schedule-words'
import { useIsPhone } from '../phone/context'
import { MessageActs } from './Acts'
import { AskBlock } from './AskBlock'
import { MessageAttachments, SessionScope } from './Attachments'
import { FileItem } from './FileItem'
import { FindBar } from './Find'
import { I } from './icons'
import { useFind } from './use-find'
import { copied, copyFrom } from './copy'
import { at, following, stillHeight, type Seen } from './follow'
import { Mk } from './Mark'
import { MEASURE } from './pane-classes'
import { PullLink } from './PullLink'
import { SentElsewhere } from './Receipts'
import { Rich } from './Rich'
import { isFresh, useRevealedText } from './reveal'
import { gapAbove, type RowKind } from './spacing'
import { ThreadLink } from './ThreadLink'
import { Tip } from './Tip'
import type { Target } from './use-point'

// The conversation of a thread or of a track's agent: messages, a turn's
// steps (open while it runs, one line once it has ended), structural lines
// with their Undo, and asks as blocks.

// Where the reader was in each conversation, for when they return (R44), with
// the sizes its items were measured at so the place is found again exactly.
const places = new Map<
  string,
  { top: number; end: boolean; sizes?: VirtualItem[] }
>()

const WARN = 'text-status-pending'
const GROUP = 'max-w-180 divide-y overflow-hidden rounded-lg border bg-card'
const LINK =
  'text-foreground hover:decoration-muted-foreground underline underline-offset-2'

const dayOf = (iso: string) => new Date(iso).toDateString()

function dayLabel(iso: string): string {
  const d = new Date(iso)
  const days = Math.round(
    (new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) /
      86400000,
  )
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return d.toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'short',
  })
}

// ---- a structural line and its Undo (A18) ----

function Line({ item }: { item: Extract<Item, { kind: 'line' }> }) {
  const surface = useSurface()
  return (
    <div
      className={cn(
        'text-muted-foreground text-meta flex max-w-180 items-center gap-2',
        item.tone === 'error' && WARN,
      )}
    >
      <span className="min-w-0">
        <Rich text={item.text} />
        {item.open && (
          <>
            {' · '}
            <Pressable className={LINK} onClick={() => surface.openThread(item.open!)}>
              Open
            </Pressable>
          </>
        )}
        {item.undo && (
          <>
            {' · '}
            <Pressable className={LINK} onClick={() => surface.undo(item.undo!)}>
              Undo
            </Pressable>
          </>
        )}
        {item.undone && (
          <>
            {' · '}
            <s className="text-faint">Undo</s>
          </>
        )}
      </span>
      {item.fix && <Fixes fix={item.fix} />}
    </div>
  )
}

// The ways out of a failure, where the host has the pages: add credits, or
// connect the organization's own key or subscription (work 164).
function Fixes({ fix }: { fix: Fix }) {
  const surface = useSurface()
  const connections = surface.host.connections
  const billing = fix === 'credits' ? surface.host.billing : undefined
  if (!billing && !connections) return null
  return (
    <span className="-my-0.5 flex flex-none gap-1">
      {billing && (
        <Button size="xs" variant="secondary" onClick={() => surface.openExternal(billing)}>
          Add credits
        </Button>
      )}
      {connections && (
        <Button size="xs" variant="ghost" onClick={() => surface.openExternal(connections)}>
          {fix === 'credits' ? 'Use your own key' : 'Check connected keys'}
        </Button>
      )}
    </span>
  )
}

// ---- a turn's work: one line, open to see its steps and thinking ----

// A turn's steps, running or folded: their arguments read as plain mono, not as chips.
const STEPS =
  'mt-1.5 flex flex-col gap-1 [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-foreground'

// Opened, the fold has the room of two things between it and what follows.
const FOLD_BODY = cn(STEPS, 'mb-2 ml-1.5 border-l pl-[0.8125rem]')

// One fixed slot for a row's status icon, so the small working dot and the
// chevron or check that replaces it take the same room and the text holds still.
const SLOT = 'flex size-3.5 flex-none items-center justify-center'

const FOLD =
  'group text-muted-foreground hover:text-foreground focus-visible:text-foreground flex max-w-full min-w-0 items-center gap-1.5 rounded-sm text-meta outline-none'

// Marks hang in the margin: in a pane with room beside the measure, a bullet, a
// number, a chevron or a dot sits left of the text's edge, and every line of
// text starts on it. Without the room they stay inside the text.
const HANG = {
  marks: '@min-[49rem]:[--marks:0rem]',
  fold: '@min-[49rem]:-ml-5',
  body: '@min-[49rem]:-ml-[0.8125rem] @min-[49rem]:pl-3',
  steps: 'pl-5 @min-[49rem]:pl-0',
}

function StepLine({ step }: { step: Step }) {
  return (
    <div
      className={cn(
        'text-muted-foreground text-meta flex items-start gap-1.5',
        step.status === 'failed' && WARN,
      )}
    >
      <span
        className={cn(
          SLOT,
          '[&>svg]:text-faint h-lh',
          step.status === 'failed' && '[&>svg]:text-status-pending',
        )}
      >
        {step.status === 'running' ? (
          <Mk mark="working" small />
        ) : step.status === 'done' ? (
          I.check
        ) : (
          I.x
        )}
      </span>
      <span className="min-w-0">
        <Rich text={step.title} />
        {step.since && step.status === 'running' && <Since at={step.since} />}
        {step.status === 'failed' ? ' · failed' : ''}
      </span>
    </div>
  )
}

// How long a step has run, ticking.
function Since({ at }: { at: string }) {
  const now = useNow(true)
  return <span className="tabular-nums"> · {liveClock(now - Date.parse(at))}</span>
}

const seconds = (ms: number) => `${Math.max(1, Math.round(ms / 1000))}s`

function EntryView({ entry }: { entry: Entry }) {
  if (entry.kind === 'step') return <StepLine step={entry} />
  // A message drawn in the conversation: its first line, to tell which steps led to it.
  if (entry.kind === 'said')
    return (
      <div className="text-foreground text-meta mt-2 truncate first:mt-0">
        {firstLine(entry.text)}
      </div>
    )
  // Thinking the model hid has nothing to show but its length.
  return (
    <div className="text-faint text-meta">
      {entry.text ? (
        <Rich text={entry.text} />
      ) : (
        `Thought${entry.ms === null ? '' : ` for ${seconds(entry.ms)}`}`
      )}
    </div>
  )
}

const firstLine = (text: string) =>
  (text.split('\n').find((l) => l.trim()) ?? '')
    .replace(/^[#>*\-\s]+/, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`]/g, '')

const amount = (n: number) => n.toLocaleString()

const failures = (entries: Entry[]) =>
  entries.filter((en) => en.kind === 'step' && en.status === 'failed').length

// What the line says: how long the turn worked, and in how many steps; "+"
// when its start is not read yet, so there are more.
function workLabel(item: Extract<Item, { kind: 'work' }>): string {
  const n = item.entries.filter((en) => en.kind === 'step').length
  const took = item.ms !== null && item.ms >= 1000 ? formatDuration(item.ms) : null
  const steps = n ? `${amount(n)}${item.whole ? '' : '+'} ${n === 1 && item.whole ? 'step' : 'steps'}` : null
  if (item.silent) return ['Nothing to say', steps, took].filter(Boolean).join(' · ')
  if (took) return [`Worked for ${took}`, steps].filter(Boolean).join(' · ')
  return steps ? `Ran ${steps}` : 'Worked'
}

// m:ss, growing to h:mm:ss. Tabular figures keep the header from shifting.
function liveClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  const h = Math.floor(m / 60)
  const pad = (n: number) => String(n % 60).padStart(2, '0')
  if (h > 0) return `${h}:${pad(m)}:${pad(s)}`
  return `${m}:${pad(s)}`
}

// The same words, in the same colour, while the turn runs and after.
function Failed({ n }: { n: number }) {
  if (!n) return null
  return (
    <>
      {' · '}
      <span className={WARN}>{amount(n)} failed</span>
    </>
  )
}

// While a turn is running its steps stay in view: a closed line reads as an
// idle page. Settling collapses them, once, to the summary.
const LIVE_TAIL = 3

function LiveWork({ item }: { item: Extract<Item, { kind: 'work' }> }) {
  const now = useNow(true)
  const elapsed = item.since && Math.max(0, now - Date.parse(item.since))
  const failed = failures(item.entries)
  // Its messages are drawn above it.
  const entries = item.entries.filter((en) => en.kind !== 'said')
  const nowEntry = entries[entries.length - 1]
  // Only the latest few stay in view, so a long turn holds its height.
  const [all, setAll] = useState(false)
  const before = Math.max(0, entries.length - LIVE_TAIL)
  const spoken =
    nowEntry?.kind === 'step'
      ? nowEntry.title
      : nowEntry?.kind === 'thinking'
        ? 'Thinking'
        : entries.length
          ? 'Working'
          : 'Starting'
  return (
    <div className="max-w-180" data-live="running">
      <div data-nocopy="" className={cn('relative z-2 text-muted-foreground text-meta flex items-center gap-1.5', HANG.fold)}>
        <span className={SLOT}>
          <Mk mark="working" small />
        </span>
        <span className="min-w-0 tabular-nums">
          <span className="font-medium text-[var(--live)]">Running</span>
          {elapsed !== null && ` · ${liveClock(elapsed || 0)}`}
          <Failed n={failed} />
        </span>
      </div>
      {entries.length > 0 && (
        <div className={cn(STEPS, HANG.steps)}>
          {before > 0 && (
            <Pressable
              type="button"
              aria-expanded={all}
              // Open, it stays in view down a long turn, so it can be closed from anywhere in it.
              // The steps going past it are covered in the pane's padding above too.
              className={cn(FOLD, 'self-start', all && "bg-background before:bg-background sticky top-0 z-1 self-stretch py-1 before:absolute before:inset-x-0 before:bottom-full before:h-6 before:content-['']")}
              onClick={() => setAll(!all)}
            >
              <span className={SLOT}>
                <ChevronRight className={cn('size-3.5 transition-transform', all && 'rotate-90')} />
              </span>
              {all ? 'Hide' : ''} {amount(before)}
              {item.whole ? '' : '+'} earlier
            </Pressable>
          )}
          {entries.slice(all ? 0 : before).map((en) => (
            <EntryView key={en.key} entry={en} />
          ))}
        </div>
      )}
      <span className="sr-only" role="status">
        Running. {spoken}
        {failed > 0 ? `. ${failed} failed` : ''}
      </span>
    </div>
  )
}

function Work({ item }: { item: Extract<Item, { kind: 'work' }> }) {
  if (!item.settled) return <LiveWork item={item} />
  return <SettledWork item={item} />
}

function SettledWork({ item }: { item: Extract<Item, { kind: 'work' }> }) {
  // A phone shows what was said, not how long it took (mock 3); a turn with a failed step still says so.
  const phone = useIsPhone()
  if (phone && !failures(item.entries)) return null
  const said = (
    <span className="min-w-0 text-left">
      {workLabel(item)}
      <Failed n={failures(item.entries)} />
    </span>
  )
  // Its steps were all subagents, which have their own rows, or are not read yet.
  if (!item.entries.length)
    return (
      <div className="text-muted-foreground text-meta max-w-180">
        {said}
      </div>
    )
  return (
    <Collapsible className="max-w-180">
      {/* A finger's reach is taller than the line: the space above it counts too. */}
      <CollapsibleTrigger
        data-fold
        className={cn(FOLD, HANG.fold, "relative pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-top-3 pointer-coarse:before:bottom-0 pointer-coarse:before:content-['']")}
      >
        <span className={SLOT}>
          <ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
        </span>
        {said}
      </CollapsibleTrigger>
      <CollapsibleContent className={cn(FOLD_BODY, HANG.body)}>
        {item.entries.map((en) =>
          // Of a silent turn this is the one place its words are: whole.
          item.silent && en.kind === 'said' ? (
            <div key={en.key} className="text-foreground text-meta mt-2 first:mt-0">
              <Rich text={en.text} />
            </div>
          ) : (
            <EntryView key={en.key} entry={en} />
          ),
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

// ---- what another thread's agent sent this one ----

// One line: whose it is, and how it begins. Opened, the whole of it and the way to that thread.
function Passed({ item }: { item: Extract<Item, { kind: 'passed' }> }) {
  const surface = useSurface()
  const thread = useS((s) => (item.from ? s.rows.session.get(item.from) : undefined))
  return (
    <Collapsible className="max-w-180" data-passed>
      <CollapsibleTrigger data-fold className={cn(FOLD, HANG.fold)}>
        <span className={SLOT}>
          <ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
        </span>
        <span className="min-w-0 truncate text-left">
          <span className="font-medium">{thread?.title || 'Another thread'}</span>
          <span className="group-data-[state=open]:hidden"> · {firstLine(item.text)}</span>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className={cn(FOLD_BODY, HANG.body, 'text-muted-foreground text-meta')}>
        <Rich text={item.text} />
        {thread && (
          <Pressable className={cn(LINK, 'mt-1 self-start')} onClick={() => surface.openThread(thread.id)}>
            Open thread
          </Pressable>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

// ---- subagents: one group of rows, one line each (work 148) ----

const count = (n: number) =>
  n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n)

// What a row says after its name: what it does now while it runs, else how it
// ended, by its answer's first line.
function subLine(r: SubRow): string {
  const { sub } = r
  if (sub.status === 'running') return r.activity ?? 'Starting'
  if (sub.status === 'failed') return sub.error?.message ?? 'Failed'
  if (sub.status === 'stopped') return 'Stopped'
  const first = sub.result?.split('\n').find((l) => l.trim())
  return first?.replace(/^[#>*\-\s]+/, '') ?? 'Done'
}

function SubagentGroup({ subs }: { subs: SubRow[] }) {
  return (
    <div className={GROUP} data-subagents>
      {subs.map((r) => (
        <SubagentRow key={r.key} row={r} />
      ))}
    </div>
  )
}

// A subagent's row: mark, name, a line. No time while it
// runs, since the turn's live line ticks; how long it took once it has ended.
// Opened in place: what kind it is and what it spent, its steps and answer.
function SubagentRow({ row: r }: { row: SubRow }) {
  const { sub, steps } = r
  const running = sub.status === 'running'
  const failed = sub.status === 'failed'
  const meta = [
    sub.agentType,
    sub.background && 'background',
    sub.toolCalls &&
      `${sub.toolCalls} ${sub.toolCalls === 1 ? 'tool call' : 'tool calls'}`,
    sub.tokens && `${count(sub.tokens)} tokens`,
  ].filter(Boolean)
  const answer = sub.error?.message ?? sub.result
  return (
    <Collapsible data-subagent={sub.status}>
      <CollapsibleTrigger data-fold className="hover:bg-accent focus-visible:bg-accent flex h-9 w-full cursor-default items-center gap-2 px-3 text-left transition-colors outline-none">
        <span
          className={cn(
            'text-faint flex w-4 flex-none justify-center',
            failed && WARN,
          )}
        >
          {running ? (
            <Mk mark="working" />
          ) : sub.status === 'completed' ? (
            I.check
          ) : (
            I.x
          )}
        </span>
        <span
          className={cn(
            'max-w-[55%] flex-none truncate font-medium',
            !running && 'text-muted-foreground',
          )}
          title={sub.name}
        >
          {sub.name}
        </span>
        <span
          className={cn(
            'text-muted-foreground text-meta min-w-0 flex-1 truncate',
            failed && WARN,
          )}
        >
          <Rich text={subLine(r)} />
        </span>
        {!running && sub.durationMs ? (
          <span className="text-faint flex-none text-xs tabular-nums">
            {formatDuration(sub.durationMs)}
          </span>
        ) : null}
      </CollapsibleTrigger>
      <CollapsibleContent className="text-meta flex flex-col gap-1.5 pr-3 pb-2.5 pl-9">
        {meta.length > 0 && (
          <div className="text-faint tabular-nums">{meta.join(' · ')}</div>
        )}
        {steps.map((st) => (
          <StepLine key={st.key} step={st} />
        ))}
        {!steps.length && !answer && (
          <div className="text-muted-foreground">No steps yet</div>
        )}
        {answer && (
          <div
            className={cn(
              'text-foreground/85 max-h-60 overflow-y-auto',
              sub.error && WARN,
            )}
          >
            <Rich text={answer} />
            {sub.resultTruncated && (
              <span className="text-muted-foreground"> …</span>
            )}
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

// ---- one item ----

// A turn on its way, dimmed until it lands, with a word on why.
const PENDING: Record<string, string> = {
  sending: 'Sending…',
  queued: 'Queued',
}

// Rows' one-line heights by kind, as drawn, without the space above them (spacing.ts).
const ESTIMATE: Partial<Record<RowKind, number>> = {
  day: 20,
  user: 44,
  agent: 24,
  work: 20,
  line: 20,
  passed: 20,
  file: 144,
  sent: 74,
}

// A reply, with a caret at the end of its last line while it streams: inside
// the text, so the reply is as tall streaming as it is when complete. Streamed
// text is revealed at a steady pace (reveal.ts), and a reply that arrives
// while the thread is open fades in, block by block as they appear; one drawn
// from history does not.
function Reply({
  text,
  streaming,
  at,
}: {
  text: string
  streaming: boolean
  at: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const shown = useRevealedText(text, streaming)
  const [fades] = useState(() => streaming || isFresh(at))
  useLayoutEffect(() => {
    if (!streaming) return
    const last = [
      ...(ref.current?.querySelectorAll(
        'p, li, h1, h2, h3, h4, h5, h6, pre, td',
      ) ?? []),
    ].pop()
    last?.classList.add('caret-end')
    return () => last?.classList.remove('caret-end')
  }, [shown, streaming])
  return (
    <div ref={ref} data-msg-text data-find className={cn('max-w-180', HANG.marks, fades && 'oc-reveal')}>
      <Rich text={shown} size="reading" />
    </div>
  )
}

// A message is drawn as sent at once (B2): "Sending…" only once sending is
// slow, so the usual echo, a moment later, changes nothing drawn.
const SLOW_SEND_MS = 1500

function useLate(on: boolean, ms: number): boolean {
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!on) return
    const t = setTimeout(() => setLate(true), ms)
    return () => {
      clearTimeout(t)
      setLate(false)
    }
  }, [on, ms])
  return on && late
}

// A message leaving the dock (work 134) for its place in the conversation:
// where it was, so it travels there instead of vanishing and reappearing.
const leftDock = new Map<string, DOMRect>()
const reduced = () =>
  typeof matchMedia === 'function' &&
  matchMedia('(prefers-reduced-motion: reduce)').matches

function useArrival(key: string) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const from = leftDock.get(key)
    const el = ref.current
    if (!from || !el || reduced()) {
      leftDock.delete(key)
      return
    }
    // Measured a frame later, once the list has placed and followed it.
    el.style.opacity = '0'
    const raf = requestAnimationFrame(() => {
      leftDock.delete(key)
      el.style.opacity = ''
      const to = el.getBoundingClientRect()
      const dy = from.top - to.top
      if (Math.abs(dy) < 2) return
      el.animate(
        [
          { transform: `translateY(${dy}px)`, backgroundColor: 'transparent' },
          { transform: 'translateY(0)' },
        ],
        { duration: 280, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
      )
    })
    return () => {
      cancelAnimationFrame(raf)
      el.style.opacity = ''
    }
  }, [key])
  return ref
}

// On the measure like the agent's text, so the reading edge stays put; a
// quiet fill says whose turn it is.
function UserTurn({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  const slow = useLate(item.state === 'sending', SLOW_SEND_MS)
  const pending =
    item.state && (item.state !== 'sending' || slow) && PENDING[item.state]
  const arrive = useArrival(item.key)
  return (
    <div ref={arrive} className="bg-foreground/[4.5%] dark:bg-muted/50 w-fit max-w-180 rounded-lg px-3.5 py-2.5">
      {(item.author || item.via) && (
        <div data-msg-line className="text-muted-foreground text-meta">
          {[item.author, item.via].filter(Boolean).join(' · ')}
        </div>
      )}
      {item.run ? <Scheduled run={item.run} /> : <SentFrom turn={item.key} text={item.text} />}
      <div data-msg-text className={cn(pending && 'opacity-60')}>
        {item.text && <div data-find><Rich text={item.text} size="reading" /></div>}
        {item.attachments && (
          <MessageAttachments
            attachments={item.attachments}
            sending={item.state === 'sending'}
            at={item.at}
            className={cn(item.text && 'mt-2')}
          />
        )}
      </div>
      {pending && <div className="text-faint text-meta mt-1">{pending}</div>}
      {item.state === 'failed' && <NotSent item={item} />}
    </div>
  )
}

// A message the person sent from another thread (work 182) says which, and opens it. One that already
// links to that thread (Look at this) says so in its own words.
function SentFrom({ turn, text }: { turn: string; text: string }) {
  const surface = useSurface()
  const from = useS((s) => sentFrom(s.rows.op.values(), turn))
  const title = useS((s) => (from ? s.rows.session.get(from)?.title : null))
  if (!from || text.includes(`/t/${from}`)) return null
  return (
    <Pressable type="button" className="text-muted-foreground hover:text-foreground text-meta mb-0.5 block" onClick={() => surface.openThread(from)}>
      From <span className="underline underline-offset-2">{title || 'another thread'}</span>
    </Pressable>
  )
}

// What a run began with (design 027): the schedule's instruction, under when it runs. The schedule opens
// in the thread it is on; one that has ended is only named.
function Scheduled({ run }: { run: string }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const sid = useContext(SessionContext)
  const s = useS((st) => {
    const of = sid ? st.rows.session.get(sid)?.runOf : null
    if (of) return st.rows.schedule.get(of.scheduleId)
    // A turn in the schedule's own thread: the one whose last run it is, or the only one there.
    const here = [...st.rows.schedule.values()].filter((x) => x.sessionId === sid)
    return here.find((x) => x.lastRun?.id === run) ?? (here.length === 1 ? here[0] : undefined)
  })
  if (!s) return <div className="text-muted-foreground text-meta mb-0.5">Schedule</div>
  return (
    <Pressable className="text-muted-foreground hover:text-foreground text-meta mb-0.5 block" onClick={() => surface.openSchedule(s, phone)}>
      Schedule · {whenInWords(s.when)}
    </Pressable>
  )
}

// A refused message the person has moved on from: history, where it was sent. One still theirs to
// act on is by the box instead (the tray's step), with Send again and Edit.
function NotSent({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  const surface = useSurface()
  const sid = useContext(SessionContext)
  return (
    <div className="text-meta mt-1 flex items-start gap-2">
      <span className={cn(WARN, 'min-w-0 flex-1')}>
        Not sent{item.reason ? ` · ${item.reason}` : ''}
      </span>
      {item.fix && <Fixes fix={item.fix} />}
      {sid && (
        <Button
          size="xs"
          variant="ghost"
          className="-my-0.5 flex-none"
          onClick={() => surface.dismissUnsent(sid, item.key)}
        >
          Dismiss
        </Button>
      )}
    </div>
  )
}

// ---- what the agent has not read yet (work 134) ----

type UserItem = Extract<Item, { kind: 'user' }>

// A waiting message offers to stop the agent once the wait is long enough to
// notice: a step that has run this long may run for minutes.
const LONG_WAIT_MS = 8_000

function useNow(on: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [on, ms])
  return now
}

// What waits by the composer: not read yet, or on its way to a working agent.
const docked = (i: Item, working: boolean): i is UserItem =>
  i.kind === 'user' &&
  (i.state === 'waiting' ||
    i.state === 'next' ||
    (working && (i.state === 'sending' || i.state === 'queued')))

function dock(
  all: Item[],
  working: boolean,
  read: Record<string, true> = {},
): { items: Item[]; waiting: UserItem[] } {
  const items: Item[] = []
  const waiting: UserItem[] = []
  for (const i of all) {
    if (docked(i, working) && !read[i.key]) waiting.push(i)
    else if (i.kind === 'user' && read[i.key]) items.push({ ...i, state: undefined, behind: undefined })
    else items.push(i)
  }
  return { items, waiting }
}

// Above the composer, in the order sent: each message the agent will read,
// with what it waits on, a way to send it now, and to take it back to edit
// or remove before the agent reads it.
function Dock({ sid, items }: { sid: string; items: UserItem[] }) {
  const surface = useSurface()
  const now = useNow(items.some((i) => i.behind))
  // One "Send now" for the stack: it stops the turn, and every waiting message goes in.
  const last = items[items.length - 1]
  return (
    <div
      className={cn('flex flex-none flex-col gap-1.5 pt-2', MEASURE)}
      data-dock
    >
      {items.map((item) => (
        <Waiting
          key={item.key}
          item={item}
          now={now}
          action={item === last && item.state !== 'sending' && !item.behind?.compacting}
          onSendNow={() => surface.sendNow(sid)}
          onWithdraw={
            takesBack(item)
              ? (edit) => surface.withdraw(sid, item, { edit })
              : undefined
          }
        />
      ))}
    </div>
  )
}

function Waiting({
  item,
  now,
  action,
  onSendNow,
  onWithdraw,
}: {
  item: UserItem
  now: number
  action: boolean
  onSendNow: () => void
  onWithdraw?: (edit: boolean) => Promise<void>
}) {
  const [taking, setTaking] = useState(false)
  const takeBack = (edit: boolean) => {
    if (!onWithdraw || taking) return
    setTaking(true)
    void onWithdraw(edit).finally(() => setTaking(false))
  }
  const slow = useLate(item.state === 'sending', SLOW_SEND_MS)
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    return () => {
      if (el) leftDock.set(item.key, el.getBoundingClientRect())
    }
  }, [item.key])
  // From when it began waiting: the later of the step's start and its own.
  const waited = item.behind
    ? now - Math.max(Date.parse(item.behind.since), Date.parse(item.at))
    : 0
  const compacting = !!item.behind?.compacting
  const long = compacting || waited >= LONG_WAIT_MS
  const status =
    item.state === 'sending'
      ? slow
        ? 'Sending…'
        : 'Sent'
      : item.state === 'queued'
        ? 'Queued · the computer is starting'
        : item.state === 'next' && !item.behind?.compacting
          ? 'Read when this turn ends'
          : item.behind
            ? null
            : 'Read at the next step'
  return (
    <div
      ref={box}
      className="border-border/80 animate-in fade-in-0 slide-in-from-bottom-1 ease-snappy max-w-180 rounded-lg border border-dashed px-3.5 py-2.5 duration-200"
      data-waiting={item.state}
    >
      {(item.author || item.via) && (
        <div className="text-muted-foreground text-meta">
          {[item.author, item.via].filter(Boolean).join(' · ')}
        </div>
      )}
      {item.run ? <Scheduled run={item.run} /> : <SentFrom turn={item.key} text={item.text} />}
      <div className="text-foreground/80 line-clamp-3">
        <Rich text={item.text} size="reading" />
      </div>
      <div className="text-faint text-meta mt-1.5 flex min-h-6 items-center gap-2">
        <Mk mark="working" small />
        <span className="min-w-0 flex-1 truncate">
          {status ?? (
            <>
              {compacting ? 'Read once the conversation is compacted' : <>Waits for <Rich text={item.behind!.title} /></>}
              {long && (
                <span className="tabular-nums">
                  {' '}
                  · {formatDuration(waited)}
                </span>
              )}
            </>
          )}
        </span>
        {onWithdraw && (
          <>
            <Tip label="Back to the box to change it (↑ in an empty box)">
              <Button
                size="xs"
                variant="ghost"
                className="flex-none"
                disabled={taking}
                onClick={() => takeBack(true)}
              >
                Edit
              </Button>
            </Tip>
            <Tip label="Take it back before the agent reads it">
              <Button
                size="xs"
                variant="ghost"
                className="flex-none"
                disabled={taking}
                onClick={() => takeBack(false)}
              >
                Remove
              </Button>
            </Tip>
          </>
        )}
        {action && (
          <Tip label="Stop the current step so the agent reads this now (⌘↵ or Ctrl+↵ when sending)">
            <Button
              size="xs"
              variant={long ? 'secondary' : 'ghost'}
              className="flex-none"
              onClick={onSendNow}
            >
              Send now
            </Button>
          </Tip>
        )}
      </div>
    </div>
  )
}

// The transcript is rebuilt whenever an event arrives, so an unchanged item
// is a new object with the same fields: compare those.
const sameItem = (a: { item: Item }, b: { item: Item }) => {
  const x = a.item as unknown as Record<string, unknown>
  const y = b.item as unknown as Record<string, unknown>
  const keys = Object.keys(x)
  return (
    keys.length === Object.keys(y).length && keys.every((k) => x[k] === y[k])
  )
}

const ItemView = memo(function ItemView({ item }: { item: Item }) {
  switch (item.kind) {
    case 'user':
      return <UserTurn item={item} />
    case 'agent':
      return (
        <Reply text={item.text} streaming={!!item.streaming} at={item.at} />
      )
    case 'work':
      return <Work item={item} />
    case 'ask':
      return <AskBlock ask={item.ask} />
    case 'file':
      return <FileItem file={item.file} run={item.run} at={item.at} />
    case 'sent':
      return <SentElsewhere op={item.op} />
    case 'subagents':
      return <SubagentGroup subs={item.subs} />
    case 'passed':
      return <Passed item={item} />
    case 'line':
      return <Line item={item} />
  }
}, sameItem)

// A message that is written and here: it has an address (work 194).
const pointable = (item: Item) =>
  (item.kind === 'agent' && !item.streaming) || (item.kind === 'user' && !item.state)

// A message ends short of the pane's edge by what its acts need beside it (4.25rem): the pane, less the
// margin before it (MEASURE) and that. The widest panes have the room outside the measure.
const BESIDE = 'max-w-[min(45rem,100%)] [@media(hover:hover)]:max-w-[min(45rem,100cqw-5.25rem,50cqw+18.25rem)]'

// What can be done with a whole message, right beside it while the pointer is on it: level with its first
// line, and with the top of the view once that has scrolled away, so they are straight across from any
// line. Nothing shows at rest. A phone has no hover: there a passage is selected.
function MsgActs({ sid, mine, above }: {
  sid: string
  mine: boolean
  // The message is above a bot's line: `sid` is the bot, and its place is one in the bot's own log.
  above?: boolean
}) {
  const surface = useSurface()
  const ref = useRef<HTMLDivElement>(null)
  const target = (): Target | null => {
    const msg = ref.current?.closest<HTMLElement>('[data-msg]')
    const text = msg?.querySelector<HTMLElement>('[data-msg-text]')
    const st = surface.store.getState()
    const at = seqOf(above ? st.above[sid]?.events : st.convos[sid]?.events, msg?.dataset.msg ?? '')
    if (!text || at === null) return null
    const all = document.createRange()
    all.selectNodeContents(text)
    return { parts: [{ at, q: null }], text: copied(all, text)?.text ?? '' }
  }
  return (
    <div
      ref={ref}
      data-msg-acts
      data-nocopy=""
      // As high as the message and touching it: a pointer that goes across from any line keeps them.
      className="absolute inset-y-0 left-full w-15 pl-1 [@media(hover:none)]:hidden"
    >
      <div
        className={cn(
          'invisible sticky top-0 flex w-fit opacity-0 transition-opacity delay-75 duration-100 group-hover/msg:visible group-hover/msg:opacity-100',
          mine && 'mt-2.5',
        )}
      >
        <MessageActs sid={sid} target={target} />
      </div>
    </div>
  )
}

// ---- the scroll area ----

// A day's first item, or the item itself: what the virtual list draws.
type Row = { key: string; gap: number; day?: string; item?: Item; above?: boolean }

// Where a thread became a bot, on the bot's page (design 028 8.3).
const BOT_LINE = 'bot-line'
const NO_ITEMS: Item[] = []

function DayLine({ at, fresh }: { at: string; fresh?: boolean }) {
  return (
    <div
      data-nocopy=""
      className={cn(
        'text-faint after:bg-border text-meta flex max-w-180 items-center gap-3 font-medium after:h-px after:flex-1 after:content-[\'\']',
        fresh && 'animate-in fade-in-0 duration-300',
      )}
    >
      {dayLabel(at)}
    </div>
  )
}

// A link to one of the reader's pull requests is drawn as that result (work 118), and one to a
// thread as that thread (work 194).
const messageLink: MarkdownLink = (href, plain) => {
  const ref = threadRef(href)
  return ref ? <ThreadLink {...ref} plain={plain} /> : <PullLink href={href} plain={plain} />
}

export function Conversation(props: {
  sid: string
  id?: string
  // Short feeds sit on the composer. Long ones scroll upward from there.
  anchor?: 'end'
  // The bot whose page this is, when `sid` is the reader's conversation with it: what was said in the
  // bot's own thread before it was one is read above the conversation (design 028 8.3).
  above?: string
}) {
  // One list per conversation: its measured sizes are its own.
  return (
    <SessionScope sid={props.sid}>
      <MarkdownLinkContext.Provider value={messageLink}>
        <Transcript key={props.sid} {...props} />
      </MarkdownLinkContext.Provider>
    </SessionScope>
  )
}

function Transcript(props: {
  sid: string
  id?: string
  anchor?: 'end'
  above?: string
}) {
  const { sid, id, anchor, above: bot } = props
  const surface = useSurface()
  const convo = useConversation(sid)
  // Two logs in sequence, never merged: the bot's own up to where it became one, then the conversation's.
  // Each is paged by its own places, and a place in one is never compared with a place in the other.
  const botFrom = useS((s) => (bot ? (s.rows.session.get(bot)?.botFromSeq ?? null) : null))
  const aboveLog = useS((s) => (bot ? s.above[bot] : undefined))
  // The line shows once the conversation is read to its start: what is above it is then next.
  const crossed = !!bot && botFrom !== null && convo.loaded && !convo.hasEarlier
  const aboveEvents = useMemo(() => (crossed && aboveLog ? personTurns(aboveLog.events) : []), [crossed, aboveLog])
  const aboveItems = useMemo(
    () => (aboveEvents.length ? buildTranscript(aboveEvents, surface.me, null) : NO_ITEMS),
    [aboveEvents, surface],
  )
  const aboveEarlier = crossed && (aboveLog?.hasEarlier ?? true)
  // What the agent has not read yet waits by the composer, and joins the
  // conversation where the agent reads it (work 134).
  const readByAgent = useS((s) => s.readByAgent)
  const { items, waiting } = useMemo(
    () => dock(convo.items, convo.working, readByAgent),
    [convo.items, convo.working, readByAgent],
  )
  const ref = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const [atEnd, setAtEnd] = useState(true)
  const pin = (next: boolean) => {
    pinned.current = next
    setAtEnd((prev) => (prev === next ? prev : next))
  }
  // How tall the rows were when a fold was opened, until they have grown by it.
  const opened = useRef<number | null>(null)
  // The first row drawn: a new one means earlier items arrived above (work 139).
  const firstKey = useRef<string | undefined>(undefined)
  // The content's height at the last render.
  const height = useRef(0)
  const lastKey = useRef<string | undefined>(undefined)
  // Where the pane was when last looked at, by the reader or by itself.
  const seen = useRef<Seen>({ top: 0, bottom: 0, view: 0 })

  // A window of a longer conversation sits on the composer from its first
  // drawing, and stays there, so earlier items arriving do not move it.
  const [windowed, setWindowed] = useState(false)
  if (convo.loaded && convo.hasEarlier && !windowed) setWindowed(true)
  const fromEnd = anchor === 'end' || windowed

  const rows: Row[] = []
  let day = ''
  let prev: RowKind | undefined
  const draw = (item: Item, above?: boolean) => {
    const d = dayOf(item.at)
    if (rows.length > 0 && d !== day) {
      rows.push({ key: `day-${above ? 'above:' : ''}${item.key}`, gap: gapAbove(prev, 'day'), day: item.at })
      prev = 'day'
    }
    day = d
    // The two logs name their events apart, so a row above the line is keyed apart too.
    rows.push({ key: above ? `above:${item.key}` : item.key, gap: gapAbove(prev, item.kind), item, above })
    prev = item.kind
  }
  for (const item of aboveItems) draw(item, true)
  if (crossed) {
    // It has no day of its own: it stands with what is under it, or at the end of what is above it.
    const at = items[0]?.at ?? aboveItems[aboveItems.length - 1]?.at
    if (at) draw({ kind: 'line', key: BOT_LINE, text: 'This thread became a bot here. What is above is part of what the bot knows.', tone: 'muted', at })
  }
  for (const item of items) draw(item)

  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => ref.current,
    // A row's height before it is drawn: its kind's one-line height, so a
    // new row (a reply's first words) mounts at about its size, and following
    // the end does not overshoot and come back once it is measured.
    estimateSize: (i) => {
      const r = rows[i]
      let size = ESTIMATE[r.item?.kind ?? 'day'] ?? 56
      // A running turn is as tall as its steps, so following the end does not
      // jump when the row is measured.
      if (r.item?.kind === 'work' && !r.item.settled) {
        const n = r.item.entries.filter((en) => en.kind !== 'said').length
        if (n) size += 2 + Math.min(LIVE_TAIL + 1, n) * 24
      }
      return r.gap + size
    },
    getItemKey: (i) => rows[i].key,
    // The list starts below the pane's padding and the "Earlier messages"
    // line, which are not counted: the rows drawn either side of the view cover them.
    overscan: 6,
    initialMeasurementsCache: places.get(sid)?.sizes,
  })
  const remember = (el: HTMLDivElement, end: boolean) =>
    places.set(sid, { top: el.scrollTop, end, sizes: v.measurementsCache })
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  // The still page (follow.ts), from the first message that arrives here with
  // the reader at the end; a conversation just opened sits at its end. Once a reply reaches the foot of the view the page stays where it is and
  // the reply runs on below, unless the reader follows it there.
  const list = useRef<HTMLDivElement>(null)
  const still = useRef<{ key?: string; on: boolean; over: boolean }>({ on: false, over: false })
  // The list is told where it is now, not by the scroll event: it takes that
  // for a reader's scroll, and corrects the rows' heights a frame late.
  const toEnd = (el: HTMLDivElement) => {
    // Rows still gliding to their place make the pane look taller than it is:
    // the end is where they will be.
    const box = still.current.on ? list.current : null
    el.scrollTop = box
      ? box.offsetTop - el.offsetTop + box.offsetHeight + parseFloat(getComputedStyle(el).paddingBottom) - el.clientHeight
      : el.scrollHeight
    if (v.scrollOffset !== el.scrollTop) {
      v.scrollOffset = el.scrollTop
      redraw()
    }
    seen.current = at(el)
    remember(el, true)
  }
  // Whether the next message takes the reader to it from above the end: the page
  // left the end for them, or they sent it, and they have not scrolled since.
  const take = useRef(false)
  const sent = useRef<string | undefined>(undefined)
  // Makes the room under the last message; true when that message is new.
  const makeRoom = (el: HTMLDivElement): boolean => {
    const box = list.current
    if (!box || !convo.loaded) return false
    let i = rows.length - 1
    while (i >= 0 && rows[i].item?.kind !== 'user') i--
    const key = rows[i]?.key
    const was = still.current
    const fresh = key !== was.key
    if (fresh) {
      // A thread's first message, still being answered, is new as it opens.
      const first = i === 0 && items.some((it) => it.kind === 'work' && !it.settled)
      if (take.current) pin(true)
      take.current = false
      const on = was.on || (pinned.current && (was.key !== undefined || first))
      still.current = { key, on, over: false }
    }
    const row = v.measurementsCache[i]
    if (!row || !still.current.on) return false
    const css = getComputedStyle(el)
    // The rows' own part of the view: without its padding, and with the space
    // above the message, which goes past the top.
    const view =
      el.clientHeight -
      parseFloat(css.paddingTop) -
      parseFloat(css.paddingBottom) +
      rows[i].gap
    const least = stillHeight(row, view)
    box.style.minHeight = `${least}px`
    const over = v.getTotalSize() > least + 1
    if (over && !still.current.over) {
      still.current.over = true
      if (!fresh && pinned.current) {
        pin(false)
        take.current = true
      }
    }
    // The view growing back gives the room back (a phone's keyboard going down, a waiting message
    // read): the page left the end for a reader who has not moved since, so it follows again.
    if (!over && still.current.over && take.current && !pinned.current) pin(true)
    // Steps folding to one line can bring the end back into view.
    if (!over && pinned.current) still.current.over = false
    return fresh
  }
  // The page turning to a new message: the rows start where they were.
  const glide = (from: number, el: HTMLDivElement) => {
    const by = el.scrollTop - from
    if (by < 2 || by > el.clientHeight || reduced()) return
    list.current?.animate(
      [{ transform: `translateY(${by}px)` }, { transform: 'translateY(0)' }],
      { duration: 280, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
    )
  }
  // Whether the reader has left the end or come back to it since last seen.
  // Every render looks first, since the virtualizer re-renders on a scroll
  // before the pane's own scroll handler runs.
  const look = (el: HTMLDivElement) => {
    const now = at(el)
    if (now.view === seen.current.view && now.top !== seen.current.top)
      take.current = false
    pin(following(pinned.current, seen.current, now))
    seen.current = now
  }

  // Opening a conversation: where the reader left it, else its end.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const was = places.get(sid)
    pin(was ? was.end : true)
    if (was && !was.end) {
      el.scrollTop = was.top
      seen.current = at(el)
    } else toEnd(el)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The events before the window are read before the reader reaches them:
  // within two viewports of its top, once they have left the end. A reader at
  // the end asks for nothing, so a long turn that folds to a few rows is not
  // read through just by being open; content shorter than the pane cannot be
  // scrolled, so it is read until it fills.
  const earlier = (el: HTMLDivElement) => {
    if (
      !convo.loaded ||
      !(convo.hasEarlier || aboveEarlier) ||
      el.scrollTop >= 2 * el.clientHeight
    )
      return
    if (pinned.current && el.scrollHeight > el.clientHeight) return
    // The conversation to its start first, then the bot's own thread above the line.
    if (convo.hasEarlier) void surface.earlier(sid)
    else if (bot) surface.earlierAbove(bot)
  }

  // After every change: follow the end only if the reader is at it. Safari
  // has no scroll anchoring, so earlier items arriving above are compensated
  // here, by what they added to the height: the pane's own position is read
  // now, since a scroll the pane has not been told of yet must not be undone.
  // Items measured above the view are compensated by the virtualizer.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    look(el)
    // What is opened is read from its top: the page holds still and it grows
    // below, where following the end would take its line out of view.
    if (opened.current !== null && v.getTotalSize() > opened.current) {
      opened.current = null
      if (seen.current.bottom > 1) pin(false)
    }
    const last = items[items.length - 1]
    // The person's own new message takes them to it.
    if (
      last &&
      last.key !== lastKey.current &&
      ((last.kind === 'user' && last.state === 'sending') ||
        // Its optimistic row's key; the server's own follows in its place.
        // One pointed at with Look at this is sent from where the person reads, and leaves them there.
        (last.kind === 'sent' && last.key.startsWith('say:') && !lookOf(routeView(last.op).text)))
    )
      pin(true)
    lastKey.current = last?.key
    const mine = waiting.filter((w) => w.state === 'sending').pop()?.key
    if (mine && mine !== sent.current) {
      sent.current = mine
      take.current = true
    }
    const turned = makeRoom(el)
    const grew = el.scrollHeight - height.current
    height.current = el.scrollHeight
    const first = rows[0]?.key
    const above = firstKey.current !== undefined && first !== firstKey.current
    firstKey.current = first
    if (pinned.current) {
      const from = el.scrollTop
      toEnd(el)
      if (turned) glide(from, el)
    } else if (above) {
      el.scrollTop += grew
      seen.current = at(el)
      remember(el, false)
    }
    earlier(el)
  })

  const room = useRef(makeRoom)
  useLayoutEffect(() => {
    room.current = makeRoom
  })

  // The pane changing size (a growing composer, a layout change) keeps the end in view.
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      room.current(el)
      if (pinned.current) toEnd(el)
    })
    ro.observe(el)
    return () => ro.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Arriving from home at a place in it (a need's call, an ask): scrolled to the middle and marked, once.
  const arrive = useS((s) => (s.arrive?.sid === sid ? s.arrive : null))
  const events = useS((s) => s.convos[sid]?.events)
  const handled = useRef(0)
  const [flash, setFlash] = useState<string | null>(null)
  useEffect(() => {
    if (!arrive || handled.current === arrive.n || !events || !convo.loaded)
      return
    // A place before the window is read back to first: each page runs this again.
    const from = events[0]?.seq
    const before =
      arrive.at !== null
        ? from !== undefined && arrive.at < from
        : !!arrive.call && !anchorKey(items, events, null, arrive.call)
    if (before && convo.hasEarlier) return void surface.earlier(sid)
    const k = anchorKey(items, events, arrive.at, arrive.call)
    if (!k) return
    const row = rows.findIndex((r) => r.key === k)
    if (row < 0) return
    handled.current = arrive.n
    pin(false)
    v.scrollToIndex(row, { align: 'center' })
    // A link to a passage marks the passage (PassageMarks), not the message.
    setFlash(arrive.q ? null : k)
    const t = setTimeout(() => setFlash(null), 1600)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arrive, events, items, convo.loaded, convo.hasEarlier])

  // A link made before the thread was a bot names the bot and a place in its own log (design 028 8.3): it
  // opens above the line, where the message is. A place that is not there (what the bot did by itself, or
  // anything since) is in the bot's own turns, shown in place of the conversation.
  const arriveBot = useS((s) => (bot && s.arrive?.sid === bot && (s.arrive.at !== null || s.arrive.call) ? s.arrive : null))
  useEffect(() => {
    if (!bot || !arriveBot || handled.current === arriveBot.n || !convo.loaded) return
    const own = () => {
      handled.current = arriveBot.n
      surface.openOwn()
    }
    if (botFrom === null) return own()
    // The conversation is read to its start before anything above it is.
    if (convo.hasEarlier) return void surface.earlier(sid)
    if (!aboveLog) return surface.earlierAbove(bot)
    const k = anchorKey(aboveItems, aboveEvents, arriveBot.at, arriveBot.call)
    const row = k ? rows.findIndex((r) => r.key === `above:${k}`) : -1
    if (row < 0) {
      const from = aboveLog.events[0]?.seq
      const before = arriveBot.at !== null ? from === undefined || arriveBot.at < from : true
      if (before && aboveLog.hasEarlier) return surface.earlierAbove(bot)
      return own()
    }
    handled.current = arriveBot.n
    pin(false)
    v.scrollToIndex(row, { align: 'center' })
    const key = rows[row].key
    setFlash(arriveBot.q ? null : key)
    const t = setTimeout(() => setFlash(null), 1600)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arriveBot, aboveLog, aboveItems, botFrom, convo.loaded, convo.hasEarlier])

  const find = useFind({ sid, convo, rows, v, ref, unpin: () => pin(false) })

  const onScroll = () => {
    const el = ref.current
    if (!el) return
    look(el)
    remember(el, pinned.current)
    earlier(el)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {find.on && <FindBar find={find} />}
      <div className="@container relative flex min-h-0 flex-1 flex-col">
        <div
          className={cn(
            'scroll-edges flex min-h-0 w-full min-w-0 flex-1 outline-none [scrollbar-width:thin] flex-col gap-4 overflow-x-hidden overflow-y-auto pt-6 pb-8 [overflow-anchor:none]',
            MEASURE,
          )}
          id={id}
          data-conversation
          // Takes the focus from the reading keys (keys.ts), not from Tab.
          tabIndex={-1}
          onCopy={copyFrom}
          onClickCapture={(e) => {
            if ((e.target as Element).closest('[data-fold][aria-expanded=false]'))
              opened.current = v.getTotalSize()
          }}
          ref={ref}
          onScroll={onScroll}
        >
          {convo.loaded && <PaintMark of="thread" session={sid} key={sid} />}
          {fromEnd && <div className="min-h-0 flex-1" aria-hidden />}
          {/* Seen only by a reader who reaches the top before a page lands. */}
          {convo.loaded && (convo.hasEarlier || aboveEarlier) && (
            <div
              className="text-faint text-meta flex-none self-center"
              data-earlier
              data-nocopy=""
            >
              Earlier messages
            </div>
          )}
          {/* A conversation not read yet is empty, then drawn whole at its end.
              The mark shows only if that takes long: by its delay, not a timer. */}
          {!convo.loaded && convo.known && rows.length === 0 && (
            <div
              className="animate-in fade-in-0 fill-mode-both flex flex-none justify-center py-3 delay-[400ms] duration-300"
              data-reading
            >
              <Mk mark="working" />
            </div>
          )}
          {rows.length > 0 && (
            // Every row has its space above it, the first too (taken back here): a row
            // that stops being the first when earlier ones land keeps its height.
            <div
              ref={list}
              className="relative flex-none"
              style={{ height: v.getTotalSize(), marginTop: -rows[0].gap }}
            >
              {v.getVirtualItems().map((it) => {
                const row = rows[it.index]
                return (
                  <div
                    key={it.key}
                    ref={v.measureElement}
                    data-index={it.index}
                    data-row-key={row.key}
                    data-msg={row.item && pointable(row.item) ? row.item.key : undefined}
                    data-above={row.above || undefined}
                    className="absolute left-0 flex w-full flex-col"
                    data-arrived={flash === row.key || undefined}
                    // By top, not a transform: what sticks to the view inside a row (MsgActs) does not see a transform.
                    style={{ paddingTop: row.gap, top: it.start }}
                  >
                    {row.item ? (
                      <div
                        data-msg-body={pointable(row.item) || undefined}
                        className={cn(
                          (row.item.kind === 'agent' || row.item.kind === 'user') && BESIDE,
                          // As wide as its words, so its acts stand near them; a block that fills the measure still does.
                          pointable(row.item) && 'group/msg relative w-fit has-[pre,table,hr]:w-full',
                          flash === row.key &&
                            'animate-arrive -mx-2 rounded-md px-2',
                        )}
                      >
                        {row.above && bot ? (
                          // What it holds (files, links to it) is the bot's own thread's.
                          <SessionScope sid={bot}>
                            <ItemView item={row.item} />
                            {pointable(row.item) && <MsgActs sid={bot} mine={row.item.kind === 'user'} above />}
                          </SessionScope>
                        ) : (
                          <>
                            <ItemView item={row.item} />
                            {pointable(row.item) && <MsgActs sid={sid} mine={row.item.kind === 'user'} />}
                          </>
                        )}
                      </div>
                    ) : (
                      <DayLine at={row.day!} fresh={leftDock.has(row.key.slice(4))} />
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
        {!atEnd && (
          <Button
            size="sm"
            variant="float"
            shape="pill"
            // Not over the few lines a phone's keyboard leaves: it is back once the keyboard is down.
            className="absolute bottom-3 left-1/2 z-2 -translate-x-1/2 in-data-[keyboard]:hidden"
            onClick={() => {
              const el = ref.current
              if (!el) return
              pin(true)
              toEnd(el)
            }}
          >
            Jump to latest
          </Button>
        )}
      </div>
      {waiting.length > 0 && <Dock sid={sid} items={waiting} />}
    </div>
  )
}
