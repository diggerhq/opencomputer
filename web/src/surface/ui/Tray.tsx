import { useId, useMemo, useState, type ReactNode } from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { agedSummary, type NextStep } from '../store/next-step'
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
// It shares the input's left edge. While the person types it is one line: the question being
// answered, or the summary's opening.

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
  const pull = step.kind === 'merge' || step.kind === 'proposal' ? step.pull : null
  const refused = useS((s) => (pull ? refusalOf(pull, s.unmerged) : null))
  let ask: ReactNode = null
  let more: ReactNode = null
  let acts: ReactNode = null

  if (step.kind === 'need') {
    const { need, at, of } = step
    ask = <Rich text={need.what} />
    if (need.holds) more = `Waiting on this: ${need.holds}`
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
        {of > 1 && (
          <Tip label="Next question">
            <Button
              variant="ghost"
              className="text-faint text-meta -mr-1 h-8 gap-0.5 px-2 font-normal tabular-nums pointer-coarse:min-h-11"
              aria-label={`Question ${at + 1} of ${of}. Show the next`}
              onClick={() => onTurn(thread.needs[(at + 1) % of].id)}
            >
              {at + 1} of {of}
              {I.chevR}
            </Button>
          </Tip>
        )}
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
        <div aria-live="polite" className={cn('min-w-0 break-words', inset && 'pr-8')}>
          {ask && <div className="text-reading font-medium text-pretty">{ask}</div>}
          {more && <p className="text-muted-foreground text-meta mt-0.5">{more}</p>}
        </div>
      )}
      {acts && <div className="flex max-w-full flex-wrap items-center gap-2 empty:hidden">{acts}</div>}
    </div>
  )
}

// ---- the tray ----

// The composer's frame is padded for the input; the tray fills it to the edges.
const FRAME = 'bg-[color-mix(in_oklab,var(--card),var(--foreground)_2.5%)] text-reading @container relative -mx-1.5 -mt-1.5 rounded-t-[11px] border-b'

export function Tray({ thread, step, draftKey, onTurn }: { thread: ThreadView; step: NextStep | null; draftKey: string; onTurn: (needId: string) => void }) {
  const surface = useSurface()
  const page = thread.session.page
  const mine = useS((s) => s.me === thread.session.owner.id)
  const draft = useS((s) => s.drafts[draftKey] ?? '')
  // A draft from an earlier visit is not typing: whoever comes back sees the whole of it first.
  const [found] = useState(draft)
  const typing = !!draft.trim() && draft !== found
  // Opened again while typing, until the draft is sent or cleared.
  const [held, setHeld] = useState(false)
  if (held && !typing) setHeld(false)
  // With little room a long one shows its opening until asked.
  const [all, setAll] = useState(false)
  const id = useId()

  const summary = page && !page.hiddenAt ? page.summary : null
  const blocks = useMemo(() => (summary ? parseSummary(summary) : []), [summary])
  if (!blocks.length && !step) return null

  const first = blocks[0]?.kind === 'text' ? blocks[0].text : null
  const line = step?.kind === 'need' ? step.need.what : (first ?? (step?.kind === 'proposal' ? step.proposal.what : null))
  if (typing && !held && line)
    return (
      <section aria-label="Where it stands" className={FRAME} data-tray="folded">
        <button
          type="button"
          aria-expanded={false}
          title="Show all of it"
          className="text-muted-foreground hover:text-foreground focus-visible:focus-ring flex w-full items-center gap-2 rounded-t-[inherit] px-4 py-2 text-left text-sm leading-6 outline-none pointer-coarse:min-h-11"
          // The box keeps the focus, and the person their place in it.
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => setHeld(true)}
        >
          <span className="min-w-0 flex-1 truncate">{plain(line.replace(/\s*\n\s*/g, ' '))}</span>
          <span aria-hidden className="text-faint rotate-180">{I.chev}</span>
        </button>
      </section>
    )

  const putAway = (e: React.MouseEvent) => {
    surface.dismissPage(thread.id, {
      ...(step?.kind === 'need' ? { needId: step.need.id } : {}),
      ...(step?.kind === 'proposal' ? { proposalId: step.proposal.id } : {}),
    })
    // From the keyboard, on to the box; a tap must not raise a phone's keyboard.
    if (e.detail === 0) (e.currentTarget.closest('[data-composer]')?.querySelector('[data-draft]') as HTMLElement | null)?.focus()
  }

  return (
    <section aria-label="Where it stands" className={FRAME} data-tray="open">
      <div className="grid gap-5 px-4 py-4">
        {blocks.length > 0 && (
          <div className="-m-1 max-h-[45dvh] overflow-y-auto overscroll-contain p-1">
            <div id={id} className="grid gap-4 select-text">
              {blocks.map((b, i) => (
                <div key={i} className={cn('min-w-0', i === 0 && mine && 'pr-8', i > 0 && !all && '@max-[480px]:hidden')}>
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
            {agedSummary(thread.session) && <p className="text-faint text-meta mt-2">{asOf(page?.at)}</p>}
          </div>
        )}
        {step && <Step step={step} thread={thread} onTurn={onTurn} inset={mine && !blocks.length} />}
      </div>
      {mine && (
        <Tip label="Put away">
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-faint hover:text-foreground absolute top-3.5 right-2 after:absolute pointer-coarse:after:-inset-2"
            aria-label="Put away"
            onClick={putAway}
          >
            {I.x}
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
