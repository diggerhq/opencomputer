import { useEffect, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { derive, type NeedRow } from '@opencomputer/sdk/computer'
import { useHome, useList, useS, useSurface } from '../hooks'
import { askLine, failureLine, ixOf, underView, type ThreadView } from '../store/views'
import { choices } from '../ui/ask-choices'
import { Clear, Examples } from '../ui/Home'
import { accepts, since, suggests, usePath } from '../ui/home-row'
import { Mk } from '../ui/Mark'
import { Receipts } from '../ui/Receipts'
import { useKeptScroll } from './context'
import { heldKey, useAnswer, useAnswerNeed, useHeld, useReply } from './held'
import { Choices, type Choice } from './kit'
import { atOnce } from './nav'
import { PRESS } from './press'

// Home on a phone (work 195): the same home, its box at the foot. What waits is a card, the question
// whole and its answers in it; what is moving comes after, on the page, as there is no list beside it.

export function PhoneHome() {
  const home = useHome()
  const list = useList()
  const held = useHeld((s) => s.held)
  const needsYou = home.needsYou.filter((r) => !held.includes(heldKey(r.kind, r.id)))
  const working = useWorking()
  const ref = useKeptScroll('home')
  // A reply begun here is home's: away from it, the box is for a new thread again.
  useEffect(() => () => useReply.setState({ need: null }), [])
  const clear = !needsYou.length && !home.suggested.length && !home.toLookAt.length
  const first = clear && !list.things.length && !list.loose.length && !list.earlier.length && !list.done.length && !list.earlierMore && !list.doneMore
  return (
    <div ref={ref} data-phone-scroll="" className="absolute inset-0 overflow-y-auto overscroll-contain px-2 pt-2 pb-10">
      <div className="flex flex-col gap-8">
        {first && <h2 className="pt-10 text-center text-xl font-semibold tracking-tight">What are you working on?</h2>}
        <Receipts sid={null} className="w-full" />
        {first && <Examples />}
        {clear && !first && <Clear />}
        {/* The screen's title says what these are. */}
        {needsYou.length > 0 && (
          <div className="grid gap-2.5">
            {needsYou.map((r) => (
              <NeedsYou key={`${r.kind}:${r.id}`} r={r} />
            ))}
          </div>
        )}
        {home.suggested.length > 0 && (
          <Group title="Suggested" cards>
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
  for (const t of [...list.things, ...list.loose]) walk(t)
  return out.sort((a, b) => b.session.lastActiveAt.localeCompare(a.session.lastActiveAt))
}

function Group({ title, cards, children }: { title: string; cards?: boolean; children: ReactNode }) {
  return (
    <section>
      <h2 className={cn('text-strong px-3.5 text-[1.0625rem] font-semibold tracking-tight', cards ? 'mb-2.5' : 'mb-1')}>{title}</h2>
      <div className={cn(cards && 'grid gap-2.5')}>{children}</div>
    </section>
  )
}

// What asks for the person: the one thing raised off the page. Where it is from, what it says, whole,
// and the answers across it.
function Card(props: { text: string; from: string; at?: string | null; failed?: boolean; onOpen: () => void; acts?: Choice[] }) {
  return (
    <article className="bg-lift shadow-lift rounded-[22px]">
      <button
        type="button"
        onClick={props.onOpen}
        className={cn(PRESS, 'block w-full rounded-[22px] px-3.5 pt-3.5 text-left active:scale-100 active:opacity-60', props.acts?.length ? 'pb-3' : 'pb-4')}
      >
        <span className="text-muted-foreground text-meta flex">
          {props.failed && <span className="text-status-error flex-none font-medium whitespace-pre">Stopped · </span>}
          <span className="min-w-0 flex-1 truncate">{props.from}</span>
          {props.at && <span className="text-faint flex-none pl-3">{props.at}</span>}
        </span>
        <span className="text-strong mt-1 block text-[1.0625rem] leading-[1.4] font-medium tracking-[-0.011em] text-pretty">{props.text}</span>
      </button>
      {props.acts && <Choices of={props.acts} className="px-2 pb-2" />}
    </article>
  )
}

// Everything else is on the page itself: a name and a line under it.
function Row(props: { text: string; line: string; at?: string | null; live?: boolean; onOpen: () => void; onDown?: () => void }) {
  return (
    <button
      type="button"
      onClick={props.onOpen}
      onPointerDown={props.onDown}
      className={cn(PRESS, 'active:bg-fill flex min-h-14 w-full items-center gap-3 rounded-[18px] px-3.5 py-2.5 text-left active:scale-100')}
    >
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-3">
          <span className="text-reading min-w-0 flex-1 truncate font-medium">{props.text}</span>
          {props.at && <span className="text-faint text-meta flex-none">{props.at}</span>}
        </span>
        <span className="text-muted-foreground text-meta flex items-center gap-2">
          {props.live && <Mk mark="working" small />}
          <span className="min-w-0 truncate">{props.line}</span>
        </span>
      </span>
    </button>
  )
}

// What a row's answers are: a need's options where they are few and short enough to read there, else
// the recommended one beside the way to them all, which is the thread. One with no options is answered
// in words, here, in home's box.
function needChoices(need: NeedRow, pick: (i: number) => void, open: () => void, reply: () => void): Choice[] {
  const opts = need.options ?? []
  if (!opts.length) return [{ label: 'Answer…', way: 'write', run: reply }]
  const all = opts.map((o, i) => ({ label: o.label, pick: need.recommend === i, run: () => pick(i) }))
  if (opts.length <= 3 && opts.every((o) => o.label.length <= 60)) return all
  return [...all.filter((c) => c.pick), { label: `All ${opts.length} answers`, way: 'all', run: open }]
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
  const row = { from: path, at: since(r.since), onOpen: open }
  if (need)
    return (
      <Card
        {...row}
        text={r.what ?? need.what}
        acts={needChoices(need, (i) => answerNeed(need, { option: i }), open, () => write(() => useReply.setState({ need: need.id }), `need:${need.id}`))}
      />
    )
  if (ask) {
    const cs = choices(ask).slice(0, 3)
    return (
      <Card
        {...row}
        text={r.what ?? askLine(ask)}
        acts={
          cs.length
            ? cs.map((c) => ({ label: c.label, pick: c.primary, run: () => answer(heldKey(r.kind, r.id), c.label, () => surface.answer(r.threadId, ask.id, c.answer)) }))
            : [{ label: 'Answer…', way: 'write', run: () => write(open, `t:${r.threadId}`) }]
        }
      />
    )
  }
  const failed = r.kind === 'failure'
  return <Card {...row} failed={failed} text={r.what ?? (failed ? (session && failureLine(session)) || 'It stopped with an error' : 'Needs you')} />
}

function Suggested({ r }: { r: derive.SuggestedRow }) {
  const surface = useSurface()
  const p = r.proposal
  const path = usePath(r.threadId, useS((s) => derive.topOf(ixOf(s.rows), r.threadId)))
  return (
    <Card
      text={suggests(p)}
      from={path}
      onOpen={() => surface.openThread(r.raisedIn, { at: p.atSeq ?? null, call: p.atCall ?? null })}
      acts={[
        { label: accepts(p), run: () => surface.accept(p.id) },
        { label: 'Keep as is', run: () => surface.dismissProposal(p.id) },
      ]}
    />
  )
}

function Working({ t }: { t: ThreadView }) {
  const surface = useSurface()
  const path = usePath(t.id, t.topId)
  return (
    <Row
      live
      text={t.title}
      line={t.line || (t.topId === t.id ? 'Working' : path)}
      onOpen={() => surface.openThread(t.id)}
      onDown={() => void surface.ahead(t.id)}
    />
  )
}

function LookAt({ r }: { r: derive.ToLookAtRow }) {
  const surface = useSurface()
  const title = useS((s) => s.rows.session.get(r.topId)?.title || 'New thread')
  return (
    <Row
      text={title}
      line={r.count > 1 ? `${r.note.what} · ${r.count - 1} more` : r.note.what}
      at={since(r.note.createdAt)}
      onOpen={() => surface.openThread(r.note.sessionId, { at: r.note.atSeq, call: r.note.atCall ?? null })}
    />
  )
}
