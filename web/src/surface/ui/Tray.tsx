import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { NeedRow, ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { useAnswerNeed, useMerge } from '../held'
import { agedSummary, summaryBehind, summaryWaits, type NextStep } from '../store/next-step'
import { pullAt, pullNumber, refusalOf } from '../store/pulls'
import { threadView, type ThreadView } from '../store/views'
import { docChange, editLabel, isEdit } from '../store/doc-change'
import { ago } from './day-label'
import { DocChangeView } from './DocChangeView'
import { I } from './icons'
import { resultState, threadState, type Tone } from './live-state'
import { TRAY } from './pane-classes'
import { keepFocus, once, usePress } from './press'
import { NeedAsk } from './NeedAsk'
import { Rich } from './Rich'
import { headline } from '../store/approval'
import { ApprovalBrief } from './ApprovalDetail'
import { ApprovalActs } from './AskBlock'
import { inline, linked, parseSummary, plain, type Block, type Row, type Span } from './summary'
import { Tip } from './Tip'

// Above the text box, in its frame (design 026 4.3, work 189): where the thread stands, so that
// someone who comes back need not ask, and the one next step. The agent writes the summary and the
// replies; questions, Merge and the state of what is linked come from the records.
//
// It shares the input's left edge, and stays whole while the person types: it is what they answer.
// Once they send, the suggested replies go, and the summary waits out of sight until the agent writes
// or confirms it. If the turn ends without that, or they leave and come back, the old one shows, marked
// as from before their message. Questions and Merge stay, from records. Done is not here
// but under the box, with the thread's other actions (ThreadLine).
//
// Two ways to need less of it, kept apart: collapse, which only takes it to one line and loses nothing
// (it stays current, and shows a question if one waits), and dismiss, which is on a question,
// the only thing that asks for something.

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
    <Pressable type="button" className={cn(LINK, className)} onClick={open}>
      {children}
    </Pressable>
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
      {/* Pinned to the first column: a row without a state leaves its third cell empty, and dense flow would pull the next row's name into it. */}
      <span className={cn('text-foreground min-w-0 break-words @min-[481px]:col-start-1', !state && '@max-[480px]:col-span-2')}>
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

// A summary alone, where the tray is another thread's: a bot's, beside the conversation (design 028 8.3).
export function Summary({ text }: { text: string }) {
  const blocks = useMemo(() => parseSummary(text), [text])
  return (
    <div className="@container grid gap-3 select-text">
      {blocks.map((b, i) => (
        <BlockView key={i} block={b} />
      ))}
    </div>
  )
}

// Its first paragraph, which is enough alone: under a bot's name on its Settings.
export function SummaryLead({ text }: { text: string }) {
  const lead = useMemo(() => parseSummary(text).find((b) => b.kind === 'text'), [text])
  return lead ? <Text text={lead.text} /> : null
}

// ---- the next step ----

const KEY = 'phone:hidden pointer-coarse:hidden'

function MergeAct({ pull }: { pull: ResultRow }) {
  const merge = useMerge()
  const press = usePress()
  return (
    <Button size="choice" variant="secondary" onClick={() => press(() => merge(pull))}>
      Merge #{pullNumber(pull)}
      <Kbd className={KEY}>⌘⇧M</Kbd>
    </Button>
  )
}

function Step({ step, thread, onTurn, inset }: { step: NextStep; thread: ThreadView; onTurn: (needId: string) => void; inset: boolean }) {
  const surface = useSurface()
  const phone = useIsPhone()
  // A phone's answer waits a moment for its Undo.
  const answer = useAnswerNeed()
  const press = usePress()
  const mine = useS((s) => s.me === thread.session.owner.id)
  const dismiss = (need: NeedRow) => {
    const go = (e: React.MouseEvent) => {
      // On a bot's page it may be the bot's own, whose thread is not this one.
      surface.dismissStep(need.sessionId, { needId: need.id })
      // From the keyboard, on to the box; a tap must not raise a phone's keyboard.
      if (e.detail === 0) (e.currentTarget.closest('[data-composer]')?.querySelector('[data-draft]') as HTMLElement | null)?.focus()
    }
    return mine && (
      <Button
        variant="ghost"
        size="meta"
        tone="faint"
        aria-label="Dismiss question"
        onClick={phone ? (e) => once(() => go(e)) : go}
      >
        Dismiss
      </Button>
    )
  }
  const pull = step.kind === 'merge' ? step.pull : null
  const edit = step.kind === 'proposal' && isEdit(step.proposal) ? step.proposal : null
  const doc = useS((s) => (edit ? s.rows.doc.get(edit.target) : undefined))
  const change = useMemo(() => (edit ? docChange(edit, doc) : null), [edit, doc])
  const bot = useS((s) => !!edit && !!s.rows.session.get(edit.target)?.bot)
  const refused = useS((s) => (pull ? refusalOf(pull, s.unmerged) : null))
  let ask: ReactNode = null
  let more: ReactNode = null
  let acts: ReactNode = null

  if (step.kind === 'approval') {
    ask = <ApprovalBrief key={step.ask.id} ask={step.ask} />
    acts = <ApprovalActs ask={step.ask} />
  } else if (step.kind === 'unsent') {
    const { refused } = step
    const n = refused.length
    const billing = refused.some((r) => r.fix === 'credits') ? surface.host.billing : undefined
    // The newest says why; they were refused for the same reason, as a rule.
    ask = (
      <span className="flex items-center gap-2">
        <span aria-hidden className={cn('size-1.5 flex-none rounded-full', DOT.bad)} />
        {n === 1 ? 'Your message was not sent' : `${n} messages were not sent`}
      </span>
    )
    more = (
      <>
        <span className="block">{refused[n - 1].reason}</span>
        <span className="border-border text-muted-foreground mt-2 grid gap-1.5 border-l-2 pl-3 text-reading">
          {refused.map((r) => (
            <span key={r.id} className="line-clamp-2 whitespace-pre-wrap">
              {r.text}
            </span>
          ))}
        </span>
      </>
    )
    acts = (
      <>
        {billing && (
          <Button size="choice" variant="secondary" onClick={() => press(() => surface.openExternal(billing))}>
            Add credits
          </Button>
        )}
        <Button size="choice" variant={billing ? 'outline' : 'secondary'} onClick={() => press(() => surface.sendAgain(thread.id, refused))}>
          Send again
        </Button>
        <Button
          size="choice"
          variant="outline"
          onClick={(e) => {
            press(() => surface.editUnsent(thread.id, refused))
            const box = e.currentTarget.closest('[data-composer]')?.querySelector('[data-draft]') as HTMLElement | null
            box?.focus()
          }}
        >
          Edit
        </Button>
        {mine && (
          <Button
            size="choice"
            variant="ghost"
            onClick={() =>
              press(() => {
                for (const r of refused) surface.dismissUnsent(thread.id, r.id)
              })
            }
          >
            Dismiss
          </Button>
        )}
      </>
    )
  } else if (step.kind === 'need') {
    const { need, at, of, next } = step
    ask = <NeedAsk need={need} />
    if (need.holds) more = `Waiting on this: ${need.holds}`
    acts = (
      <>
        {(need.options ?? []).map((o, i) => (
          <Button
            key={`${need.id}:${i}`}
            size="choice"
            variant={need.recommend === i ? 'secondary' : 'outline'}
            title={o.then ?? undefined}
            onClick={() => press(() => (phone ? answer(need, { option: i }) : surface.answerNeed(need.id, { option: i })))}
          >
            {o.label}
          </Button>
        ))}
        <div className="flex items-center empty:hidden">
          {of > 1 && (
            <Tip label="Next question">
              <Button
                variant="ghost"
                size="meta"
                tone="faint"
                className="gap-0.5 tabular-nums"
                aria-label={`Question ${at + 1} of ${of}. Show the next`}
                onClick={() => onTurn(next)}
              >
                {at + 1} of {of}
                {I.chevR}
              </Button>
            </Tip>
          )}
          {dismiss(need)}
        </div>
      </>
    )
  } else if (step.kind === 'proposal') {
    const p = step.proposal
    ask = change ? editLabel(bot) : <Rich text={p.what ?? (p.type === 'move' ? 'This belongs with other work.' : 'A suggestion.')} />
    // Another's to answer: the change is there to read.
    acts = (!change || mine) && (
      <>
        {!change?.stale && !change?.large && (
          <Button size="choice" variant="secondary" onClick={() => press(() => surface.accept(p.id))}>
            {p.type === 'move' ? 'Move' : 'Accept'}
          </Button>
        )}
        <Button size="choice" variant="outline" onClick={() => press(() => surface.dismissProposal(p.id))}>
          {p.type === 'move' ? 'Leave it' : 'Dismiss'}
        </Button>
      </>
    )
  } else if (step.kind === 'merge') {
    acts = (
      <>
        <MergeAct pull={step.pull} />
        <Button size="choice" variant="outline" onClick={() => press(() => surface.openResult(step.pull))}>
          Review changes<Kbd className={KEY}>Space</Kbd>
        </Button>
      </>
    )
  } else {
    acts = step.replies.map((r) => (
      <Button size="choice" variant="outline" key={r} onClick={() => press(() => surface.send(thread.id, r))}>
        {r}
      </Button>
    ))
  }
  if (refused) more = `Not merged: ${refused}`

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3" data-next={step.kind} data-need={step.kind === 'need' ? step.need.id : undefined}>
      {(ask || more) && (
        // Said when it changes: a question can come while the person is in the box.
        <div aria-live="polite" className={cn('min-w-0 break-words', (step.kind === 'approval' || change) && 'w-full', inset && 'pr-8')}>
          {ask && <div className={cn(step.kind !== 'approval' && 'text-reading font-medium text-pretty')}>{ask}</div>}
          {more && <div className="text-muted-foreground text-meta mt-0.5">{more}</div>}
        </div>
      )}
      {change && (
        <div className="-mt-3 w-full">
          <DocChangeView change={change} />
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

export function Tray({ thread, step: next, onTurn, onDone, noSummary }: {
  thread: ThreadView
  step: NextStep | null
  onTurn: (needId: string) => void
  // On a phone, whose line under the box is at its head: Done, once the agent thinks it is finished.
  onDone?: () => void
  // On a phone, until asked from the menu: what waits on the person, without the summary.
  noSummary?: boolean
}) {
  const surface = useSurface()
  const page = noSummary ? undefined : thread.session.page
  // On a phone a question, or a call to allow, stands alone and whole: it is what the person is here to answer.
  const phone = useIsPhone()
  const press = usePress()
  const alone = phone ? (next?.kind === 'need' ? next.need.id : next?.kind === 'approval' ? next.ask.id : null) : null
  // Collapsed there, it is that question only: the next one, or coming back, shows whole again.
  const [putAway, setPutAway] = useState<string | null>(null)
  const chosen = useS((s) => !!s.summaryFolded[thread.id])
  const [asked, setAsked] = useState(false)
  // The control is another element once pressed; the keyboard stays on it.
  const control = useRef<HTMLButtonElement>(null)
  const pressed = useRef(false)
  const fold = (to: boolean) => (e: React.MouseEvent) => {
    pressed.current = e.detail === 0
    if (alone) return setPutAway(to ? alone : null)
    setAsked(!to)
    surface.foldSummary(thread.id, to)
  }
  const events = useS((s) => (s.convos[thread.id]?.loaded && s.convos[thread.id]?.events) || NO_EVENTS)
  const pending = useS((s) => s.pending)
  const behind = summaryBehind(thread.session, events, pending)
  const waits = summaryWaits(thread.session, events, behind, useHereSince())
  const step = behind !== null && next?.kind === 'replies' ? null : next
  // One from before the last message gives a phone's room to the reply, until asked.
  const folded = alone ? putAway === alone : chosen || (phone && behind !== null && !step && !asked)
  useEffect(() => {
    if (pressed.current) control.current?.focus({ preventScroll: true })
    pressed.current = false
  }, [folded])
  // With little room a long one shows its opening until asked.
  const [all, setAll] = useState(false)
  const id = useId()
  const offeredToBot = useS((s) => step?.kind === 'proposal' && !!s.rows.session.get(step.proposal.target)?.bot)

  const summary = page && !waits && !alone ? page.summary : null
  const blocks = useMemo(() => (summary ? parseSummary(summary) : []), [summary])
  if (!blocks.length && !step && !onDone) return null

  const first = blocks[0]?.kind === 'text' ? blocks[0].text : null
  const unsent = step?.kind === 'unsent' ? step.refused : null
  const asks =
    step?.kind === 'need'
      ? step.need.what
      : step?.kind === 'approval'
        ? headline(step.ask)
        : unsent
          ? `Not sent: ${unsent[unsent.length - 1].text}`
          : step?.kind === 'proposal' && isEdit(step.proposal)
            ? editLabel(offeredToBot)
            : null
  const line = asks ?? first ?? (step?.kind === 'proposal' ? step.proposal.what : null)
  // The keyboard leaves room for what is written and what it answers.
  const frame = cn(TRAY, phone && 'flex min-h-0 flex-col rounded-t-[calc(var(--radius-2xl)-1px)]', step?.kind !== 'need' && 'in-data-[keyboard]:hidden')
  if (folded && line)
    return (
      <section aria-label="Where it stands" className={frame} data-tray="folded">
        <Pressable
          ref={control}
          type="button"
          aria-expanded={false}
          title="Expand"
          className="text-muted-foreground hover:text-foreground focus-visible:focus-ring flex w-full flex-none items-center gap-2 rounded-t-[inherit] py-2 pr-4 pl-4 text-left leading-6 outline-none pointer-coarse:min-h-11"
          onMouseDown={phone ? keepFocus : undefined}
          onClick={fold(false)}
        >
          {asks && <span role="img" aria-label="Needs you" className={cn("size-1.5 flex-none rounded-full", unsent ? DOT.bad : DOT.need)} />}
          <span className={cn('min-w-0 flex-1 truncate', asks && 'text-foreground', !asks && behind !== null && 'opacity-70')}>
            {plain(line.replace(/\s*\n\s*/g, ' '))}
          </span>
          <span aria-hidden className="text-faint rotate-180">{I.chev}</span>
        </Pressable>
      </section>
    )

  return (
    <section aria-label="Where it stands" className={frame} data-tray={alone ? 'asks' : 'open'}>
      {/* On a phone it scrolls when the keyboard and what is written leave it less than its height. */}
      <div className={phone ? 'grid min-h-0 gap-3.5 overflow-y-auto overscroll-contain px-3.5 py-3' : 'grid gap-5 px-4 py-4'}>
        {blocks.length > 0 && (
          // Its padding holds what reaches past the words: the focus ring, and on a phone what is pressed of Show all.
          <div className={cn('-m-1 max-h-[45dvh] overflow-y-auto overscroll-contain p-1', phone && '-my-2 py-2')}>
            <div id={id} className={cn('grid gap-4 select-text', behind !== null ? 'opacity-70' : asks && 'text-muted-foreground')}>
              {blocks.map((b, i) => (
                <div key={i} className={cn('min-w-0', i === 0 && 'pr-8', i > 0 && !all && '@max-[480px]:hidden')}>
                  <BlockView block={b} />
                </div>
              ))}
            </div>
            {blocks.length > 1 && (
              <Pressable
                type="button"
                aria-expanded={all}
                aria-controls={id}
                className="text-faint hover:text-foreground focus-visible:focus-ring relative mt-2 rounded-sm outline-none after:absolute after:-inset-x-3 after:-inset-y-2 @min-[481px]:hidden"
                onClick={() => setAll(!all)}
              >
                {all ? 'Show less' : 'Show all'}
              </Pressable>
            )}
            {(behind !== null || agedSummary(thread.session)) && (
              <p className="text-faint text-meta mt-2">
                {behind === null ? asOf(page?.at) : 'From before the last message'}
              </p>
            )}
          </div>
        )}
        {step && <Step step={step} thread={thread} onTurn={onTurn} inset={!blocks.length} />}
        {!step && onDone && (
          <div className="flex items-center gap-2.5">
            <Button size="choice" variant="secondary" onClick={() => press(onDone)}>
              Done
            </Button>
            <span className="text-faint text-meta">Looks finished</span>
          </div>
        )}
      </div>
      {line && (
        <Tip label="Collapse">
          <Button
            ref={control}
            variant="ghost"
            size="icon-sm"
            tone="faint"
            className="absolute top-3.5 right-2 after:absolute pointer-coarse:after:-inset-2"
            aria-label="Collapse"
            aria-expanded
            onMouseDown={phone ? keepFocus : undefined}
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
