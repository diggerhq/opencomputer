import type { ReactNode } from 'react'
import { derive, type NeedRow } from '@opencomputer/sdk/computer'
import { useHome, useList, useS, useSurface } from '../hooks'
import { askLine, failureLine, ixOf, underView, type ThreadView } from '../store/views'
import { choices } from '../ui/ask-choices'
import { Box, Clear, Examples, Section } from '../ui/Home'
import { accepts, LIST, since, suggests, usePath } from '../ui/home-row'
import { TitleMk } from '../ui/Mark'
import { Receipts } from '../ui/Receipts'
import { useKeptScroll } from './context'
import { heldKey, useAnswer, useHeld } from './held'
import { Act } from './kit'

// Home on a phone (work 195): the same home, the box and then what waits, in rows. A question is
// whole and its answers stand under it; what is moving comes after, as there is no list beside it.

export function PhoneHome({ start }: { start: boolean }) {
  const home = useHome()
  const list = useList()
  const held = useHeld((s) => s.held)
  const needsYou = home.needsYou.filter((r) => !held.includes(heldKey(r.kind, r.id)))
  const working = useWorking()
  const ref = useKeptScroll('home')
  const clear = !needsYou.length && !home.suggested.length && !home.toLookAt.length
  const first = clear && !list.things.length && !list.loose.length && !list.earlier.length && !list.done.length && !list.earlierMore && !list.doneMore
  return (
    <div ref={ref} data-phone-scroll="" className="absolute inset-0 overflow-y-auto overscroll-contain px-3 pt-[calc(0.75rem+env(safe-area-inset-top))] pb-8">
      <div className="flex flex-col gap-7">
        {first && <h2 className="pt-10 text-center text-xl font-semibold tracking-tight">What are you working on?</h2>}
        {/* A phone's keyboard comes up when asked for: by New thread, or a tap on the box. */}
        <Box rows={1} focus={start} pickers={false} />
        <Receipts sid={null} className="w-full" />
        {first && <Examples />}
        {clear && !first && <Clear />}
        {needsYou.length > 0 && (
          <Section title="Needs you" count={needsYou.length}>
            <div className={LIST}>
              {needsYou.map((r) => (
                <NeedsYou key={`${r.kind}:${r.id}`} r={r} />
              ))}
            </div>
          </Section>
        )}
        {home.suggested.length > 0 && (
          <Section title="Suggested" count={home.suggested.length}>
            <div className={LIST}>
              {home.suggested.map((r) => (
                <Suggested key={r.proposal.id} r={r} />
              ))}
            </div>
          </Section>
        )}
        {working.length > 0 && (
          <Section title="Working" count={working.length}>
            <div className={LIST}>
              {working.map((t) => (
                <Working key={t.id} t={t} />
              ))}
            </div>
          </Section>
        )}
        {home.toLookAt.length > 0 && (
          <Section title="Since you were last here">
            <div className={LIST}>
              {home.toLookAt.map((r) => (
                <LookAt key={r.topId} r={r} />
              ))}
            </div>
          </Section>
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

// One row, on home's grid: the mark, the whole line, where it came from and when, and the answers
// on the text's edge. The time stays when the path is cut.
function Row(props: { mark: ThreadView['mark']; text: string; from: string; at?: string | null; onOpen: () => void; onDown?: () => void; acts?: ReactNode }) {
  return (
    <div className="has-[>button:active]:bg-row-hover">
      <button
        type="button"
        onClick={props.onOpen}
        onPointerDown={props.onDown}
        className="focus-visible:focus-ring text-reading flex min-h-11 w-full items-center gap-2.5 px-3.5 py-2.5 text-left outline-none"
      >
        <TitleMk mark={props.mark} small />
        <span className="min-w-0 flex-1">
          <span className="block leading-snug font-medium text-pretty">{props.text}</span>
          <span className="text-muted-foreground text-meta mt-0.5 flex tracking-normal">
            <span className="truncate">{props.from}</span>
            {props.at && <span className="flex-none whitespace-pre"> · {props.at}</span>}
          </span>
        </span>
      </button>
      {props.acts && <div className="flex flex-wrap gap-2 pt-0.5 pr-3.5 pb-3.5 pl-[1.9375rem]">{props.acts}</div>}
    </div>
  )
}

// Which of a need's options stand in its row: all of up to three short ones; else the recommended
// one, beside More.
function inRow(need: NeedRow): number[] {
  const opts = need.options ?? []
  if (opts.length <= 3 && opts.every((o) => o.label.length <= 32)) return opts.map((_, i) => i)
  const r = need.recommend ?? null
  return r !== null && opts[r] && opts[r].label.length <= 40 ? [r] : []
}

function NeedsYou({ r }: { r: derive.NeedsYouRow }) {
  const surface = useSurface()
  const answer = useAnswer()
  const path = usePath(r.threadId, r.topId)
  const need = useS((s) => (r.kind === 'need' ? s.rows.need.get(r.id) : undefined))
  const session = useS((s) => s.rows.session.get(r.threadId))
  const ask = r.kind === 'ask' ? session?.asks.find((a) => a.id === r.id) : undefined
  const key = heldKey(r.kind, r.id)
  const openThread = () => surface.openThread(r.threadId, { at: r.atSeq, call: r.atCall })
  const row = { from: path, at: since(r.since) }
  if (need) {
    const opts = need.options ?? []
    const fit = inRow(need)
    const open = () => surface.openQuestion(need.id)
    return (
      <Row
        {...row}
        mark="needs"
        text={r.what ?? need.what}
        onOpen={open}
        acts={
          <>
            {fit.map((i) => (
              <Act key={i} pick={need.recommend === i} onClick={() => answer(key, opts[i].label, () => surface.answerNeed(need.id, { option: i }))}>
                {opts[i].label}
              </Act>
            ))}
            {opts.length > fit.length && (
              <Act variant="ghost" onClick={open}>
                More
              </Act>
            )}
            {!opts.length && <Act onClick={open}>Answer</Act>}
          </>
        }
      />
    )
  }
  if (ask) {
    const cs = choices(ask)
    return (
      <Row
        {...row}
        mark="needs"
        text={r.what ?? askLine(ask)}
        onOpen={openThread}
        acts={
          cs.length ? (
            cs.slice(0, 3).map((c) => (
              <Act key={c.label} variant={c.primary ? 'default' : 'outline'} onClick={() => answer(key, c.label, () => surface.answer(r.threadId, ask.id, c.answer))}>
                {c.label}
              </Act>
            ))
          ) : (
            <Act onClick={openThread}>Answer</Act>
          )
        }
      />
    )
  }
  const failed = r.kind === 'failure'
  return (
    <Row
      {...row}
      mark={failed ? 'failed' : 'needs'}
      text={r.what ?? (failed ? (session && failureLine(session)) || 'It stopped with an error' : 'Needs you')}
      onOpen={openThread}
    />
  )
}

function Suggested({ r }: { r: derive.SuggestedRow }) {
  const surface = useSurface()
  const p = r.proposal
  const path = usePath(r.threadId, useS((s) => derive.topOf(ixOf(s.rows), r.threadId)))
  return (
    <Row
      mark={null}
      text={suggests(p)}
      from={path}
      onOpen={() => surface.openThread(r.raisedIn, { at: p.atSeq ?? null, call: p.atCall ?? null })}
      acts={
        <>
          <Act pick onClick={() => surface.accept(p.id)}>
            {accepts(p)}
          </Act>
          <Act variant="ghost" onClick={() => surface.dismissProposal(p.id)}>
            Keep as is
          </Act>
        </>
      }
    />
  )
}

function Working({ t }: { t: ThreadView }) {
  const surface = useSurface()
  const path = usePath(t.id, t.topId)
  return (
    <Row
      mark="working"
      text={t.title}
      from={t.line || (t.topId === t.id ? 'Working' : path)}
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
      mark={null}
      text={title}
      from={r.count > 1 ? `${r.note.what} · ${r.count - 1} more` : r.note.what}
      at={since(r.note.createdAt)}
      onOpen={() => surface.openThread(r.note.sessionId, { at: r.note.atSeq, call: r.note.atCall ?? null })}
    />
  )
}
