import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { EditorView } from '@codemirror/view'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { agedSummary, summaryBehind, summaryWaits, type NextStep } from '../store/next-step'
import { pullAt, pullNumber, refusalOf } from '../store/pulls'
import { threadView, type ThreadView } from '../store/views'
import { ago } from './day-label'
import { I } from './icons'
import { resultState, threadState, type Tone } from './live-state'
import { Rich } from './Rich'
import { inline, linked, parseSummary, plain, type Block, type Row, type Span } from './summary'
import { Tip } from './Tip'

// Above the text box, in its frame (design 026 4.3, work 189): where the thread stands, so that
// someone who comes back need not ask, and the one next step. The agent writes the summary and the
// replies; questions, Merge, Done and the state of what is linked come from the records.
//
// It shares the input's left edge, and stays whole while the person types: it is what they answer.
// Once they send, the suggested replies go, and the summary waits out of sight until the agent writes
// or confirms it. If the turn ends without that, or they leave and come back, the old one shows, marked
// as from before their message. Questions, Merge and Done stay, from records.
//
// Two ways to need less of it, kept apart: collapse, which only takes it to one line and loses nothing
// (it stays current, and shows a question if one waits), and dismiss, which is on a question or a
// proposed Done, the only things that ask for something.

// ---- text ----

const LINK = 'text-foreground decoration-border hover:decoration-current focus-visible:focus-ring rounded-sm underline underline-offset-3 outline-none text-left'

function useLinked(href: string | null) {
  const surface = useSurface()
  const at = useMemo(() => (href ? linked(href) : null), [href])
  const thread = useS((s) => (at && 'thread' in at ? threadView(s.rows, s.me, at.thread) : undefined))
  const result = useS((s) => (at && 'result' in at ? s.rows.result.get(at.result) : at && 'url' in at ? pullAt(s.rows.result, at.url) : undefined))
  const open = !at
    ? null
    : 'thread' in at
      ? () => surface.openThread(at.thread)
      : result
        ? () => surface.openResult(result)
        : 'url' in at
          ? () => surface.openExternal(at.url)
          : null
  return { thread, result, open }
}

function Link({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  const { open } = useLinked(href)
  if (!open) return <>{children}</>
  return (
    <button type="button" className={cn(LINK, className)} onClick={open}>
      {children}
    </button>
  )
}

function Spans({ spans }: { spans: Span[] }) {
  return spans.map((s, i) =>
    s.kind === 'text' ? (
      s.text
    ) : s.kind === 'code' ? (
      <code key={i} className="bg-muted text-foreground rounded-sm px-1 py-px font-mono text-[0.87em]">
        {s.text}
      </code>
    ) : s.kind === 'bold' ? (
      <strong key={i} className="text-foreground font-medium">
        <Spans spans={s.spans} />
      </strong>
    ) : (
      <Link key={i} href={s.href}>
        <Spans spans={s.spans} />
      </Link>
    ),
  )
}
const Text = ({ text }: { text: string }) => <Spans spans={inline(text)} />

// ---- the state of what a row links to, as the records have it now ----

const DOT: Record<Tone, string> = {
  ok: 'bg-status-running',
  need: 'bg-status-pending',
  bad: 'bg-status-error',
  run: 'bg-[var(--live)]',
  quiet: 'bg-faint',
}

// ---- the summary ----

const DOTTED = "relative pl-4 before:absolute before:top-2.5 before:left-px before:size-1 before:rounded-full before:bg-faint before:opacity-70"
// Narrow, a row stacks: its name and state on one line, what it says under them.
const GRID = 'grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 @min-[481px]:grid-cols-[8.5rem_minmax(0,1fr)_auto] @min-[481px]:gap-x-6'

function SummaryRow({ row, states, last }: { row: Row; states: boolean; last: boolean }) {
  const { thread, result } = useLinked(row.href)
  const refused = useS((s) => !!result && refusalOf(result, s.unmerged) !== null)
  const state = thread ? threadState(thread) : result ? resultState(result, refused) : null
  return (
    <li className="contents">
      <span className={cn('text-foreground min-w-0 break-words', !state && '@max-[480px]:col-span-2')}>
        {row.href ? (
          <Link href={row.href} className="decoration-transparent">
            {plain(row.name ?? '')}
          </Link>
        ) : (
          <Text text={row.name ?? ''} />
        )}
      </span>
      {state && (
        <span className="text-faint text-meta flex items-center gap-2 self-start leading-6 whitespace-nowrap @min-[481px]:order-none @min-[481px]:col-start-3">
          <span aria-hidden className={cn('size-1.5 flex-none rounded-full', DOT[state[0]])} />
          {state[1]}
        </span>
      )}
      {row.text && (
        <span className={cn('text-muted-foreground col-span-2 min-w-0 break-words @min-[481px]:col-start-2', !last && '@max-[480px]:mb-3', states && '@min-[481px]:col-span-1')}>
          <Text text={row.text} />
        </span>
      )}
    </li>
  )
}

function BlockView({ block }: { block: Block }) {
  if (block.kind === 'text')
    return (
      <p className="text-pretty break-words">
        <Text text={block.text} />
      </p>
    )
  if (block.kind === 'bullets')
    return (
      <ul className="text-muted-foreground grid gap-2">
        {block.items.map((t, i) => (
          <li key={i} className={cn(DOTTED, 'min-w-0 break-words')}>
            <Text text={t} />
          </li>
        ))}
      </ul>
    )
  if (block.kind === 'rows')
    return (
      <ul className={cn(GRID, '[grid-auto-flow:row_dense] @min-[481px]:gap-y-2')}>
        {block.rows.map((r, i) => (
          <SummaryRow key={i} row={r} states={block.linked} last={i === block.rows.length - 1} />
        ))}
      </ul>
    )
  return (
    <dl className={cn(GRID, 'gap-y-0 @min-[481px]:gap-y-4')}>
      {block.groups.map((g, i) => (
        <div key={i} className="contents">
          <dt className="text-faint col-span-2 min-w-0 break-words @min-[481px]:col-span-1">
            <Text text={g.label} />
          </dt>
          <dd className={cn('text-muted-foreground col-span-2 min-w-0', i < block.groups.length - 1 && '@max-[480px]:mb-4')}>
            <ul className="grid gap-1">
              {g.items.map((t, j) => (
                <li key={j} className="break-words">
                  <Text text={t} />
                </li>
              ))}
            </ul>
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** A small tree in the summary's grammar (work 197): the point, its parts, links to the evidence. */
export function Brief({ text, from = 0 }: { text: string; from?: number }) {
  const blocks = useMemo(() => parseSummary(text).slice(from), [text, from])
  return (
    <div className="grid gap-4">
      {blocks.map((b, i) => (
        <BlockView key={i} block={b} />
      ))}
    </div>
  )
}

// A need's picks (work 197, mock): one bold name and the agent's guess per row. Pressing a row puts
// "Name: " in the box, so the person overrides that one in their own words; the top button takes all.
function Picks({ text, threadId }: { text: string; threadId: string }) {
  const surface = useSurface()
  const rows = useMemo(() => parseSummary(text).flatMap((b) => (b.kind === 'rows' ? b.rows : [])), [text])
  const change = (name: string) => {
    surface.setDraft(`t:${threadId}`, `${name}: `)
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`[data-draft="t:${threadId}"]`)
      const view = el && EditorView.findFromDOM(el)
      if (!view) return el?.focus()
      view.focus()
      view.dispatch({ selection: { anchor: view.state.doc.length } })
    })
  }
  // Narrow, the picks wait behind one line: the question and its one answer are the top of the tree.
  const [open, setOpen] = useState(false)
  return (
    <>
    <button
      type="button"
      aria-expanded={open}
      onClick={() => setOpen(!open)}
      className="text-muted-foreground hover:text-foreground focus-visible:focus-ring mt-1 flex items-center gap-1 rounded-sm outline-none pointer-coarse:min-h-11 @min-[481px]:hidden"
    >
      {open ? 'Hide' : 'See'} the {rows.length} picks
      <span aria-hidden className={cn('[&_svg]:size-3.5', open && 'rotate-90')}>{I.chevR}</span>
    </button>
    <ul className={cn('-mx-2 mt-3 grid @max-[480px]:mt-0', !open && '@max-[480px]:hidden')}>
      {rows.map((r, i) => (
        <li key={i}>
          <button
            type="button"
            onClick={() => change(plain(r.name ?? ''))}
            className="group hover:bg-row-hover focus-visible:focus-ring grid w-full grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 rounded-md px-2 py-1 text-left outline-none pointer-coarse:py-2 @min-[481px]:grid-cols-[8.5rem_minmax(0,1fr)_auto] @min-[481px]:gap-x-6"
          >
            <span className="text-muted-foreground min-w-0 break-words">{plain(r.name ?? '')}</span>
            <span className="text-foreground col-span-2 row-start-2 min-w-0 font-normal break-words @min-[481px]:col-span-1 @min-[481px]:row-start-auto">
              <Text text={r.text} />
            </span>
            <span className="text-faint text-meta col-start-2 row-start-1 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 @min-[481px]:col-start-3">
              Change
            </span>
          </button>
        </li>
      ))}
    </ul>
    </>
  )
}

// ---- the next step ----

// A choice can be a sentence: it wraps rather than run out of the frame.
const CHOICE = 'h-auto min-h-8 max-w-full px-3 py-1 text-left whitespace-normal pointer-coarse:min-h-11'
const KEY = 'pointer-coarse:hidden'
const KEY_ON = cn(KEY, 'bg-primary-foreground/15 text-primary-foreground')

function MergeAct({ pull }: { pull: ResultRow }) {
  const surface = useSurface()
  return (
    <Button className={CHOICE} onClick={() => surface.merge(pull.id)}>
      Merge #{pullNumber(pull)}
      <Kbd className={KEY_ON}>⌘⇧M</Kbd>
    </Button>
  )
}

function Step({ step, thread, onTurn, inset }: { step: NextStep; thread: ThreadView; onTurn: (needId: string) => void; inset: boolean }) {
  const surface = useSurface()
  const mine = useS((s) => s.me === thread.session.owner.id)
  const dismiss = (what: string, on: { needId: string } | { proposalId: string }) =>
    mine && (
      <Button
        variant="ghost"
        className="text-faint hover:text-foreground text-meta h-8 px-2 font-normal pointer-coarse:min-h-11"
        aria-label={`Dismiss ${what}`}
        onClick={(e) => {
          surface.dismissStep(thread.id, on)
          // From the keyboard, on to the box; a tap must not raise a phone's keyboard.
          if (e.detail === 0) (e.currentTarget.closest('[data-composer]')?.querySelector('[data-draft]') as HTMLElement | null)?.focus()
        }}
      >
        Dismiss
      </Button>
    )
  const pull = step.kind === 'merge' || step.kind === 'proposal' ? step.pull : null
  const refused = useS((s) => (pull ? refusalOf(pull, s.unmerged) : null))
  let ask: ReactNode = null
  let more: ReactNode = null
  let acts: ReactNode = null

  if (step.kind === 'need') {
    const { need, at, of } = step
    const picks = (need as { detail?: string }).detail
    ask = (
      <>
        <Rich text={need.what} />
        {picks && <Picks text={picks} threadId={thread.id} />}
      </>
    )
    if (need.holds && !picks) more = `Waiting on this: ${need.holds}`
    acts = (
      <>
        {(need.options ?? []).map((o, i) => (
          <Button
            key={`${need.id}:${i}`}
            className={CHOICE}
            variant={need.recommend === i ? 'default' : 'outline'}
            title={o.then ?? undefined}
            onClick={() => surface.answerNeed(need.id, { option: i })}
          >
            {o.label}
          </Button>
        ))}
        <div className="flex items-center empty:hidden">
          {of > 1 && (
            <Tip label="Next question">
              <Button
                variant="ghost"
                className="text-faint text-meta h-8 gap-0.5 px-2 font-normal tabular-nums pointer-coarse:min-h-11"
                aria-label={`Question ${at + 1} of ${of}. Show the next`}
                onClick={() => onTurn(thread.needs[(at + 1) % of].id)}
              >
                {at + 1} of {of}
                {I.chevR}
              </Button>
            </Tip>
          )}
          {dismiss('question', { needId: need.id })}
        </div>
      </>
    )
  } else if (step.kind === 'proposal') {
    const p = step.proposal
    const change = thread.results.find((r) => r.type === 'pr' || r.type === 'changes')
    ask = <Rich text={p.what ?? (p.type === 'done' ? 'This looks finished.' : p.type === 'move' ? 'This belongs with other work.' : 'A suggestion.')} />
    acts =
      p.type === 'done' ? (
        <>
          {pull && <MergeAct pull={pull} />}
          <Button className={CHOICE} variant={pull ? 'outline' : 'default'} onClick={() => surface.accept(p.id)}>
            Done
            <Kbd className={pull ? KEY : KEY_ON}>⌘E</Kbd>
          </Button>
          {change && (
            <Button className={CHOICE} variant="outline" onClick={() => surface.openResult(change)}>
              Review changes<Kbd className={KEY}>Space</Kbd>
            </Button>
          )}
          {dismiss('suggestion', { proposalId: p.id })}
        </>
      ) : (
        <>
          <Button className={CHOICE} onClick={() => surface.accept(p.id)}>
            {p.type === 'move' ? 'Move' : 'Accept'}
          </Button>
          <Button className={CHOICE} variant="outline" onClick={() => surface.dismissProposal(p.id)}>
            {p.type === 'move' ? 'Leave it' : 'Dismiss'}
          </Button>
        </>
      )
  } else if (step.kind === 'merge') {
    acts = (
      <>
        <MergeAct pull={step.pull} />
        <Button className={CHOICE} variant="outline" onClick={() => surface.openResult(step.pull)}>
          Review changes<Kbd className={KEY}>Space</Kbd>
        </Button>
      </>
    )
  } else {
    acts = step.replies.map((r) => (
      <Button key={r} className={CHOICE} variant="outline" onClick={() => surface.send(thread.id, r)}>
        {r}
      </Button>
    ))
  }
  if (refused) more = `Not merged: ${refused}`

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3" data-next={step.kind} data-need={step.kind === 'need' ? step.need.id : undefined}>
      {(ask || more) && (
        // Said when it changes: a question can come while the person is in the box.
        <div aria-live="polite" className={cn('min-w-0 break-words', inset && 'pr-8', step.kind === 'need' && (step.need as { detail?: string }).detail && 'basis-full')}>
          {ask && <div className="text-reading font-medium text-pretty">{ask}</div>}
          {more && <p className="text-muted-foreground text-meta mt-0.5">{more}</p>}
        </div>
      )}
      {acts && <div className="flex max-w-full flex-wrap items-center gap-2 empty:hidden">{acts}</div>}
    </div>
  )
}

// ---- the tray ----

const NO_EVENTS: never[] = []

/** Since when the person has been looking: from when the thread opened, or its window last came back into view. */
function useHereSince(): number {
  const [here, setHere] = useState(() => Date.now())
  useEffect(() => {
    const shown = () => document.visibilityState === 'visible' && setHere(Date.now())
    document.addEventListener('visibilitychange', shown)
    return () => document.removeEventListener('visibilitychange', shown)
  }, [])
  return here
}

// The composer's frame is padded for the input; the tray fills it to the edges.
const FRAME = 'bg-[color-mix(in_oklab,var(--card),var(--foreground)_2.5%)] text-reading @container relative -mx-1.5 -mt-1.5 rounded-t-[11px] border-b'

export function Tray({ thread, step: next, onTurn }: { thread: ThreadView; step: NextStep | null; onTurn: (needId: string) => void }) {
  const surface = useSurface()
  const page = thread.session.page
  const folded = useS((s) => !!s.summaryFolded[thread.id])
  // The control is another element once pressed; the keyboard stays on it.
  const control = useRef<HTMLButtonElement>(null)
  const pressed = useRef(false)
  useEffect(() => {
    if (pressed.current) control.current?.focus({ preventScroll: true })
    pressed.current = false
  }, [folded])
  const fold = (to: boolean) => (e: React.MouseEvent) => {
    pressed.current = e.detail === 0
    surface.foldSummary(thread.id, to)
  }
  const events = useS((s) => (s.convos[thread.id]?.loaded && s.convos[thread.id]?.events) || NO_EVENTS)
  const pending = useS((s) => s.pending)
  const behind = summaryBehind(thread.session, events, pending)
  const waits = summaryWaits(thread.session, events, behind, useHereSince())
  const step = behind !== null && next?.kind === 'replies' ? null : next
  // With little room a long one shows its opening until asked.
  const [all, setAll] = useState(false)
  const id = useId()

  const summary = page && !waits ? page.summary : null
  const blocks = useMemo(() => (summary ? parseSummary(summary) : []), [summary])
  if (!blocks.length && !step) return null

  const first = blocks[0]?.kind === 'text' ? blocks[0].text : null
  const asks = step?.kind === 'need' ? step.need.what : null
  const line = asks ?? first ?? (step?.kind === 'proposal' ? step.proposal.what : null)
  if (folded && line)
    return (
      <section aria-label="Where it stands" className={FRAME} data-tray="folded">
        <button
          ref={control}
          type="button"
          aria-expanded={false}
          title="Expand"
          className="text-muted-foreground hover:text-foreground focus-visible:focus-ring flex w-full items-center gap-2 rounded-t-[inherit] py-2 pr-4 pl-4 text-left leading-6 outline-none pointer-coarse:min-h-11"
          onClick={fold(false)}
        >
          {asks && <span role="img" aria-label="Needs you" className={cn("size-1.5 flex-none rounded-full", DOT.need)} />}
          <span className={cn('min-w-0 flex-1 truncate', asks && 'text-foreground', !asks && behind !== null && 'opacity-70')}>
            {plain(line.replace(/\s*\n\s*/g, ' '))}
          </span>
          <span aria-hidden className="text-faint rotate-180">{I.chev}</span>
        </button>
      </section>
    )

  return (
    <section aria-label="Where it stands" className={FRAME} data-tray="open">
      <div className="grid gap-5 px-4 py-4">
        {blocks.length > 0 && (
          <div className="-m-1 max-h-[45dvh] overflow-y-auto overscroll-contain p-1">
            <div id={id} className={cn('grid gap-4 select-text', behind !== null && 'opacity-70')}>
              {blocks.map((b, i) => (
                <div key={i} className={cn('min-w-0', i === 0 && 'pr-8', i > 0 && !all && '@max-[480px]:hidden')}>
                  <BlockView block={b} />
                </div>
              ))}
            </div>
            {blocks.length > 1 && (
              <button
                type="button"
                aria-expanded={all}
                aria-controls={id}
                className="text-faint hover:text-foreground focus-visible:focus-ring relative mt-2 rounded-sm outline-none after:absolute after:-inset-x-3 after:-inset-y-2 @min-[481px]:hidden"
                onClick={() => setAll(!all)}
              >
                {all ? 'Show less' : 'Show all'}
              </button>
            )}
            {(behind !== null || agedSummary(thread.session)) && (
              <p className="text-faint text-meta mt-2">
                {behind === null ? asOf(page?.at) : 'From before the last message'}
              </p>
            )}
          </div>
        )}
        {step && <Step step={step} thread={thread} onTurn={onTurn} inset={!blocks.length} />}
      </div>
      {line && (
        <Tip label="Collapse">
          <Button
            ref={control}
            variant="ghost"
            size="icon-sm"
            className="text-faint hover:text-foreground absolute top-3.5 right-2 aria-expanded:not-hover:bg-transparent after:absolute pointer-coarse:after:-inset-2"
            aria-label="Collapse"
            aria-expanded
            onClick={fold(true)}
          >
            {I.chev}
          </Button>
        </Tip>
      )}
    </section>
  )
}

// "As of 3h ago", then the day.
function asOf(at: string | null | undefined): string {
  const a = ago(at)
  return `As of ${/^\d+[mhd]$/.test(a) ? `${a} ago` : a}`
}
