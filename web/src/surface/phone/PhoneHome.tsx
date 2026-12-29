import { useEffect, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { cn } from '@/lib/utils'
import { derive, type NeedRow } from '@opencomputer/sdk/computer'
import { useHome, useList, useS, useSurface } from '../hooks'
import { askLine, emptyList, failureLine, ixOf, nameOf, openTops, underView, type ThreadView } from '../store/views'
import { choices } from '../ui/ask-choices'
import { Clear, Examples } from '../ui/Home'
import { accepts, meta, readFirst, since, usePath, useSuggests } from '../ui/home-row'
import { TitleMk } from '../ui/Mark'
import { Receipts } from '../ui/Receipts'
import { useKeptScroll } from './context'
import { heldKey, useAnswer, useAnswerNeed, useNeedsYou, useReply } from '../held'
import { atOnce } from './nav'
import { once } from '../ui/press'

// Home on a phone (work 195): the same home and the same rows, but a question is there whole with its
// answers under it, as a row has no room beside it. What is moving is here too, as the list is away.

export function PhoneHome() {
  const home = useHome()
  const list = useList()
  const needsYou = useNeedsYou()
  const working = useWorking()
  const ref = useKeptScroll('home')
  // A reply begun here is home's: away from it, the box is for a new thread again.
  useEffect(() => () => useReply.setState({ need: null }), [])
  const clear = !needsYou.length && !home.suggested.length && !home.toLookAt.length
  const first = clear && emptyList(list)
  return (
    <div ref={ref} data-phone-scroll="" className="absolute inset-0 flex flex-col gap-6 overflow-y-auto overscroll-contain pt-1 pb-6 *:first:mt-auto">
      {first && <h2 className="px-6 text-center text-xl font-semibold tracking-tight">What are you working on?</h2>}
      <Receipts sid={null} className="mx-6 w-auto" />
      {first && (
        <div className="px-4">
          <Examples />
        </div>
      )}
      {clear && !first && <Clear />}
      {needsYou.length > 0 && (
        <Group title="Needs you" count={needsYou.length}>
          {needsYou.map((r) => (
            <NeedsYou key={`${r.kind}:${r.id}`} r={r} />
          ))}
        </Group>
      )}
      {home.suggested.length > 0 && (
        <Group title="Suggested" count={home.suggested.length}>
          {home.suggested.map((r) => (
            <Suggested key={r.proposal.id} r={r} />
          ))}
        </Group>
      )}
      {working.length > 0 && (
        <Group title="Working">
          {working.map((t) => (
            <Working key={t.id} t={t} />
          ))}
        </Group>
      )}
      {home.toLookAt.length > 0 && (
        <Group title="Since you were last here">
          {home.toLookAt.map((r) => (
            <LookAt key={r.topId} r={r} />
          ))}
        </Group>
      )}
    </div>
  )
}

// Every open thread that works now, under a bigger one or not, latest first.
function useWorking(): ThreadView[] {
  const list = useList()
  const rows = useS((s) => s.rows)
  const me = useS((s) => s.me)
  const out: ThreadView[] = []
  const walk = (t: ThreadView) => {
    if (derive.isWorking(t.session)) out.push(t)
    for (const k of underView(rows, me, t.id).open) walk(k)
  }
  for (const t of openTops(list)) walk(t)
  return out.sort((a, b) => b.session.lastActiveAt.localeCompare(a.session.lastActiveAt))
}

// The page's edge: titles and names on one line, a row's mark in the margin.
const EDGE = 'pr-4 pl-6.5'

function Group({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section>
      <h2 className={cn(EDGE, 'text-muted-foreground text-meta mb-0.5 font-medium')}>
        {title}
        {count ? <span className="ml-1.5 font-normal tabular-nums">{count}</span> : null}
      </h2>
      {children}
    </section>
  )
}

// `lead`: the one most likely wanted. `quiet`: not an answer.
type Act = { label: string; lead?: boolean; quiet?: boolean; run: () => void }

// One row: what it says, where it is from, and under that what it can be answered with.
function Row(props: { mark?: 'needs' | 'failed' | 'working'; text: string; whole?: boolean; meta: string; onOpen: () => void; onDown?: () => void; acts?: Act[] }) {
  return (
    <div className={cn(props.acts?.length && 'pb-2')}>
      <Pressable
        type="button"
        onClick={() => once(props.onOpen)}
        onPointerDown={props.onDown}
        className={cn(EDGE, 'focus-visible:focus-ring active:bg-row-hover relative block w-full py-2 text-left outline-none')}
      >
        <span className="text-reading block font-medium">
          <TitleMk mark={props.mark ?? null} small className="absolute left-2.5" />
          <span className={cn('block', props.whole ? 'text-pretty' : 'truncate')}>{props.text}</span>
        </span>
        <span className="text-muted-foreground text-meta block truncate">{props.meta}</span>
      </Pressable>
      {!!props.acts?.length && (
        <div className={cn(EDGE, 'flex flex-wrap gap-1.5')}>
          {props.acts.map((a, i) =>
            a.quiet ? (
              <Button key={i} variant="ghost" phone="act" onClick={() => once(a.run)}>
                {a.label}
              </Button>
            ) : (
              <Button key={i} size="choice" variant={a.lead ? 'secondary' : 'outline'} onClick={() => once(a.run)}>
                {a.label}
              </Button>
            ),
          )}
        </div>
      )}
    </div>
  )
}

// What a row's answers are: a need's options where they are few and short enough to read there, else
// the recommended one beside the way to them all, which is the thread. One with no options is answered
// in words, here, in home's box.
function needChoices(need: NeedRow, pick: (i: number) => void, open: () => void, reply: () => void): Act[] {
  const opts = need.options ?? []
  if (!opts.length) return [{ label: 'Answer…', run: reply }]
  const all = opts.map((o, i) => ({ label: o.label, lead: i === need.recommend, run: () => (need.proposal?.kind === 'secret' && i === 0 ? open() : pick(i)) }))
  // A secret is given where its value is typed.
  if (opts.length <= 3 && opts.every((o) => o.label.length <= 60)) return all
  return [...all.filter((_, i) => i === need.recommend), { label: `All ${opts.length} answers`, quiet: true, run: open }]
}

function NeedsYou({ r }: { r: derive.NeedsYouRow }) {
  const surface = useSurface()
  const answer = useAnswer()
  const answerNeed = useAnswerNeed()
  const path = usePath(r.threadId, r.topId)
  const need = useS((s) => (r.kind === 'need' ? s.rows.need.get(r.id) : undefined))
  const session = useS((s) => s.rows.session.get(r.threadId))
  const ask = r.kind === 'ask' ? session?.asks.find((a) => a.id === r.id) : undefined
  const open = () => surface.openThread(r.threadId, { at: r.atSeq, call: r.atCall }, r.kind === 'need' ? { need: r.id } : undefined)
  // iOS raises the keyboard only for a focus given within the tap: what takes it is drawn at once.
  const write = (change: () => void, draft: string) => {
    atOnce(change)
    document.querySelector<HTMLElement>(`[data-draft="${draft}"]`)?.focus({ preventScroll: true })
  }
  const row = { mark: r.kind === 'failure' ? ('failed' as const) : ('needs' as const), whole: true, meta: meta(path, since(r.since)), onOpen: open }
  if (need)
    return (
      <Row
        {...row}
        text={r.what ?? need.what}
        acts={needChoices(need, (i) => answerNeed(need, { option: i }), open, () => write(() => useReply.setState({ need: need.id }), `need:${need.id}`))}
      />
    )
  if (ask) {
    const cs = choices(ask).slice(0, 3)
    return (
      <Row
        {...row}
        text={r.what ?? askLine(ask)}
        acts={
          cs.length
            ? cs.map((c) => ({ label: c.label, lead: c.primary, run: () => answer(heldKey(r.kind, r.id), c.label, () => surface.answer(r.threadId, ask.id, c.answer)) }))
            : [{ label: 'Answer…', run: () => write(open, `t:${r.threadId}`) }]
        }
      />
    )
  }
  return <Row {...row} text={r.what ?? (r.kind === 'failure' ? (session && failureLine(session)) || 'It stopped with an error' : 'Needs you')} />
}

function Suggested({ r }: { r: derive.SuggestedRow }) {
  const surface = useSurface()
  const p = r.proposal
  const text = useSuggests(p)
  const path = usePath(r.threadId, useS((s) => derive.topOf(ixOf(s.rows), r.threadId)))
  return (
    <Row
      whole
      text={text}
      meta={path}
      onOpen={() => surface.openThread(r.raisedIn, { at: p.atSeq ?? null, call: p.atCall ?? null })}
      acts={[
        readFirst(p)
          ? { label: 'See the change', lead: true, run: () => surface.openThread(p.target) }
          : { label: accepts(p), lead: true, run: () => surface.accept(p.id) },
        { label: 'Keep as is', quiet: true, run: () => surface.dismissProposal(p.id) },
      ]}
    />
  )
}

function Working({ t }: { t: ThreadView }) {
  const surface = useSurface()
  const top = useS((s) => s.rows.session.get(t.topId)?.title)
  return (
    <Row
      mark="working"
      text={t.title}
      meta={t.line || ((t.topId !== t.id && top) || 'Working')}
      onOpen={() => surface.openThread(t.id)}
      onDown={() => void surface.ahead(t.id)}
    />
  )
}

function LookAt({ r }: { r: derive.ToLookAtRow }) {
  const surface = useSurface()
  const title = useS((s) => nameOf(s.rows.session.get(r.topId)))
  return (
    <Row
      text={title}
      meta={meta(r.note.what, r.count > 1 ? `${r.count - 1} more` : null, since(r.note.createdAt))}
      onOpen={() => surface.openThread(r.note.sessionId, { at: r.note.atSeq, call: r.note.atCall ?? null })}
    />
  )
}
