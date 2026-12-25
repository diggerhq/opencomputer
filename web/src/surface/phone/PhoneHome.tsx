import type { ReactNode } from 'react'
import { derive, type NeedRow } from '@opencomputer/sdk/computer'
import { cn } from '@/lib/utils'
import { useHome, useList, useS, useSurface } from '../hooks'
import { askLine, failureLine, underView, type ThreadView } from '../store/views'
import { choices } from '../ui/ask-choices'
import { I } from '../ui/icons'
import { Mk } from '../ui/Mark'
import { heldKey, useHeld } from './held'
import { Screen, SectionHead, TabBar, short, usePath } from './kit'

// Home on a phone (work 195): what is stuck on the person, whole, answered where it stands; then
// what is moving; then what happened while they were away. Starting is the button at the corner.

export function PhoneHome({ me }: { me?: ReactNode }) {
  const home = useHome()
  const held = useHeld((s) => s.held)
  const needsYou = home.needsYou.filter((r) => !held.some((h) => h.key === heldKey(r.kind, r.id)))
  const working = useWorking()
  const clear = !needsYou.length && !home.suggested.length
  return (
    <Screen scrollKey="home" bar={<TabBar title="Home" right={me} />} className="pb-28">
      {clear ? (
        <AllClear working={working.length} />
      ) : (
        <>
          <SectionHead first count={needsYou.length}>Needs you</SectionHead>
          <div className="flex flex-col gap-2.5 px-3">
            {needsYou.map((r) => (
              <NeedCard key={`${r.kind}:${r.id}`} r={r} />
            ))}
            {home.suggested.map((r) => (
              <SuggestedCard key={r.proposal.id} r={r} />
            ))}
          </div>
        </>
      )}
      {working.length > 0 && (
        <>
          <SectionHead count={working.length}>Working</SectionHead>
          <ul>
            {working.map((t) => (
              <ThreadLine key={t.id} t={t} />
            ))}
          </ul>
        </>
      )}
      {home.toLookAt.length > 0 && (
        <>
          <SectionHead>Since you were last here</SectionHead>
          <ul>
            {home.toLookAt.map((r) => (
              <LookAtLine key={r.topId} r={r} />
            ))}
          </ul>
        </>
      )}
    </Screen>
  )
}

function AllClear({ working }: { working: number }) {
  return (
    <div className="flex flex-col items-center gap-1.5 px-8 pt-12 pb-6 text-center">
      <span className="text-muted-foreground mb-1 [&_svg]:size-5">{I.check}</span>
      <p className="text-strong text-[0.9375rem] font-medium">Nothing needs you</p>
      {working > 0 && (
        <p className="text-muted-foreground text-sm">
          {working === 1 ? 'One thread is' : `${working} threads are`} working.
        </p>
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
  for (const t of [...list.things, ...list.loose]) walk(t)
  return out.sort((a, b) => b.session.lastActiveAt.localeCompare(a.session.lastActiveAt))
}

const CARD = 'bg-card rounded-xl border border-border/70 shadow-[0_1px_2px_rgb(0_0_0/0.03)]'

// The card's head: where it came from and when, then the whole question. Tapping it opens more.
function CardHead(props: { mark: 'needs' | 'failed'; path: string; since: string; text: string; sub?: string | null; onOpen: () => void }) {
  return (
    <button type="button" onClick={props.onOpen} className="block w-full px-3.5 pt-3 text-left outline-none active:opacity-70">
      <span className="text-muted-foreground flex items-center gap-1.5 text-xs leading-4">
        <Mk mark={props.mark} small />
        <span className="min-w-0 flex-1 truncate">{props.path}</span>
        <span className="text-faint flex-none tabular-nums">{props.since}</span>
      </span>
      <span className="text-strong mt-1.5 block text-[0.9375rem] leading-[1.35] font-semibold text-pretty">
        {props.text}
      </span>
      {props.sub && <span className="text-muted-foreground mt-1 block text-sm leading-snug">{props.sub}</span>}
    </button>
  )
}

const BTN =
  'inline-flex h-11 min-w-11 items-center justify-center rounded-lg px-3.5 text-sm font-medium whitespace-nowrap outline-none transition-[transform,background-color] duration-100 active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:focus-ring'
export const PRIMARY = cn(BTN, 'bg-primary text-primary-foreground active:bg-primary/90')
export const SECONDARY = cn(BTN, 'border border-border bg-background text-foreground active:bg-pressed')
const QUIET = cn(BTN, 'text-muted-foreground px-2.5 active:bg-pressed')

function Buttons({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2 px-3.5 pt-3 pb-3.5">{children}</div>
}

// Which of a need's options stand on its card: all of up to three short ones; else the recommended
// one, beside More.
function onCard(need: NeedRow): number[] {
  const opts = need.options ?? []
  if (opts.length <= 3 && opts.every((o) => o.label.length <= 32)) return opts.map((_, i) => i)
  const r = need.recommend ?? null
  return r !== null && opts[r] && opts[r].label.length <= 40 ? [r] : []
}

function NeedCard({ r }: { r: derive.NeedsYouRow }) {
  const surface = useSurface()
  const hold = useHeld((s) => s.hold)
  const path = usePath(r.threadId, r.topId)
  const need = useS((s) => (r.kind === 'need' ? s.rows.need.get(r.id) : undefined))
  const session = useS((s) => s.rows.session.get(r.threadId))
  const ask = r.kind === 'ask' ? session?.asks.find((a) => a.id === r.id) : undefined
  const key = heldKey(r.kind, r.id)
  const openThread = () => surface.openThread(r.threadId, { at: r.atSeq, call: r.atCall })
  const since = short(r.since)
  if (need) {
    const opts = need.options ?? []
    const fit = onCard(need)
    const more = opts.length > fit.length
    const open = () => surface.openQuestion(need.id)
    return (
      <div className={CARD}>
        <CardHead mark="needs" path={path} since={since} text={r.what ?? need.what} sub={need.holds && `Holds ${need.holds}.`} onOpen={open} />
        <Buttons>
          {fit.map((i) => (
            <button
              key={i}
              type="button"
              className={i === need.recommend || (need.recommend == null && i === fit[0]) ? PRIMARY : SECONDARY}
              onClick={() => hold(key, opts[i].label, () => surface.answerNeed(need.id, { option: i }))}
            >
              {opts[i].label}
            </button>
          ))}
          {(more || !opts.length) && (
            <button type="button" className={opts.length ? QUIET : SECONDARY} onClick={open}>
              {opts.length ? 'More' : 'Answer'}
            </button>
          )}
        </Buttons>
      </div>
    )
  }
  if (ask) {
    const cs = choices(ask)
    return (
      <div className={CARD}>
        <CardHead mark="needs" path={path} since={since} text={askLine(ask)} onOpen={openThread} />
        <Buttons>
          {cs.slice(0, 3).map((c, i) => (
            <button key={c.label} type="button" className={c.primary || (!cs.some((x) => x.primary) && i === 0) ? PRIMARY : SECONDARY} onClick={() => hold(key, c.label, () => surface.answer(r.threadId, ask.id, c.answer))}>
              {c.label}
            </button>
          ))}
          {!cs.length && (
            <button type="button" className={SECONDARY} onClick={openThread}>
              Answer
            </button>
          )}
        </Buttons>
      </div>
    )
  }
  const failure = r.kind === 'failure'
  return (
    <div className={CARD}>
      <CardHead
        mark={failure ? 'failed' : 'needs'}
        path={path}
        since={since}
        text={r.what ?? (failure ? (session && failureLine(session)) || 'It stopped with an error' : 'Needs you')}
        onOpen={openThread}
      />
      <Buttons>
        <button type="button" className={SECONDARY} onClick={openThread}>
          Open thread
        </button>
      </Buttons>
    </div>
  )
}

const ACCEPT: Record<string, string> = { done: 'Mark done', wrap: 'Wrap up', move: 'Move', edit: 'Apply' }
const SAYS: Record<string, string> = { done: 'This looks finished', wrap: 'Ready to wrap up', move: 'Move this', edit: 'A change to this' }

function SuggestedCard({ r }: { r: derive.SuggestedRow }) {
  const surface = useSurface()
  const p = r.proposal
  const top = useS((s) => s.rows.session.get(r.threadId)?.title || 'New thread')
  return (
    <div className={CARD}>
      <button type="button" onClick={() => surface.openThread(r.raisedIn, { at: p.atSeq ?? null, call: p.atCall ?? null })} className="block w-full px-3.5 pt-3 text-left outline-none active:opacity-70">
        <span className="text-muted-foreground block truncate text-xs leading-4">{top}</span>
        <span className="text-strong mt-1.5 block text-[0.9375rem] leading-[1.35] font-semibold">{p.what || SAYS[p.type] || 'A suggestion'}</span>
      </button>
      <Buttons>
        <button type="button" className={PRIMARY} onClick={() => surface.accept(p.id)}>
          {ACCEPT[p.type] ?? 'Accept'}
        </button>
        <button type="button" className={QUIET} onClick={() => surface.dismissProposal(p.id)}>
          Keep as is
        </button>
      </Buttons>
    </div>
  )
}

// A thread as one line in a list: its mark, its name (bold while unread), where it stands, when.
export function ThreadLine({ t, line }: { t: ThreadView; line?: string | null }) {
  const surface = useSurface()
  return (
    <li>
      <button
        type="button"
        onClick={() => surface.openThread(t.id)}
        onPointerDown={() => void surface.ahead(t.id)}
        className="active:bg-pressed flex min-h-14 w-full items-start gap-3 px-4 py-2.5 text-left outline-none"
      >
        <span className="flex h-5 w-2 flex-none items-center justify-center">
          <Mk mark={t.mark} small />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className={cn('text-foreground min-w-0 flex-1 truncate text-[0.9375rem] leading-5', t.unread ? 'text-strong font-semibold' : 'font-medium')}>
              {t.title}
            </span>
            <span className="text-faint flex-none text-xs tabular-nums">{short(t.session.lastActiveAt)}</span>
          </span>
          {(line ?? t.line ?? t.waiting) && (
            <span className="text-muted-foreground mt-0.5 line-clamp-2 block text-sm leading-snug">{line ?? t.line ?? t.waiting}</span>
          )}
        </span>
      </button>
    </li>
  )
}

function LookAtLine({ r }: { r: derive.ToLookAtRow }) {
  const surface = useSurface()
  const title = useS((s) => s.rows.session.get(r.topId)?.title || 'New thread')
  return (
    <li>
      <button
        type="button"
        onClick={() => surface.openThread(r.note.sessionId, { at: r.note.atSeq, call: r.note.atCall ?? null })}
        className="active:bg-pressed flex min-h-14 w-full items-start gap-3 px-4 py-2.5 text-left outline-none"
      >
        <span className="flex h-5 w-2 flex-none items-center justify-center">
          <Mk mark="finished" small />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="text-foreground min-w-0 flex-1 truncate text-[0.9375rem] leading-5 font-medium">{title}</span>
            <span className="text-faint flex-none text-xs tabular-nums">{short(r.note.createdAt)}</span>
          </span>
          <span className="text-muted-foreground mt-0.5 line-clamp-2 block text-sm leading-snug">
            {r.note.what}
            {r.count > 1 && ` · ${r.count - 1} more`}
          </span>
        </span>
      </button>
    </li>
  )
}
