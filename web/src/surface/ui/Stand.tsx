import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useA, useAreas } from '../areas-hooks'
import {
  decidedOf,
  needKey,
  opLine,
  orderNeeds,
  workLine,
  workTitle,
  type AreaView,
  type NeedItem,
  type WorkView,
} from '../store/area-views'
import type { Fold } from '../store/areas-store'
import { long, ms, short } from '../store/times'
import { AskCard, AskFolded } from './AskRow'
import { Box } from './Box'
import { focusBox, useBoxFocus } from './box-focus'
import { I } from './icons'
import { MenuButton } from './MenuButton'
import { COMPOSER, HD, MEASURE } from './pane-classes'
import { ResultIcon } from './ResultIcon'
import { resultTitle } from './result-text'
import { GROUP, WorkRow } from './WorkRow'
import { WorkMark } from './WorkMark'

// "Where things stand" (design 025 section 5.2): one column for one area.
// The since line, what needs the person, the open work, what the area's
// session suggests, what was made, and the foot line; then the box. A group
// is absent until it has something in it.

const LABEL = 'text-muted-foreground text-meta flex items-center gap-2 px-1 pb-1.5 font-medium'
const FOOT = 'hover:text-foreground rounded-sm outline-none focus-visible:text-foreground focus-visible:underline aria-expanded:text-foreground'

export function Group({ label, count, aside, children }: { label: string; count?: number; aside?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={label} className="mt-6 first:mt-0">
      <h2 className={LABEL}>
        {label}
        {count !== undefined && <span className="text-faint font-normal tabular-nums">{count}</span>}
        {aside && <span className="ml-auto font-normal">{aside}</span>}
      </h2>
      {children}
    </section>
  )
}

// Arrivals that wait while the pointer is over a list or a row is selected.
function NewLine({ ids }: { ids: string[] }) {
  const areas = useAreas()
  if (!ids.length) return null
  return (
    <button
      type="button"
      className="mb-1.5 flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-dashed text-[var(--live,#1264A3)] outline-none hover:bg-row-hover focus-visible:bg-row-hover"
      onClick={() => areas.admit(ids)}
    >
      {ids.length} new
    </button>
  )
}

const kindOf = (r: ResultRow) => (r.type === 'pr' ? 'pull request' : r.type === 'changes' ? 'changes' : r.type)

function MadeRow({ r, unseen, selected }: { r: ResultRow; unseen: boolean; selected: boolean }) {
  const areas = useAreas()
  const now = useA((s) => s.now)
  const work = useA((s) => s.rows.work.get(s.rows.session.get(r.sessionId)?.workId ?? ''))
  const at = ms(r.stateAt) ?? ms(r.createdAt)
  return (
    <li data-result={r.id} data-sel={selected ? '' : undefined} className={cn('transition-colors', selected ? 'bg-row-selected' : 'hover:bg-row-hover')}>
      <button
        type="button"
        className="flex min-h-10 w-full items-center gap-2.5 py-1.5 pr-3 pl-4 text-left outline-none focus-visible:underline"
        aria-pressed={selected}
        tabIndex={selected ? 0 : -1}
        onClick={() => areas.select(selected ? null : { kind: 'result', id: r.id })}
      >
        <span className="text-muted-foreground flex w-3.5 flex-none justify-center">
          <ResultIcon result={r} />
        </span>
        <span className={cn('min-w-0 truncate', unseen ? 'text-strong font-medium' : 'text-foreground')}>{resultTitle(r)}</span>
        {unseen && (
          <span className="flex flex-none items-center gap-1 text-xs text-[var(--live,#1264A3)]">
            <span className="size-1.5 rounded-full bg-current" aria-hidden />
            new
          </span>
        )}
        <span className="text-faint text-meta ml-auto flex min-w-0 flex-none items-center gap-1.5 pl-3 max-[700px]:hidden">
          <span>{kindOf(r)}</span>
          {work && <span className="max-w-44 truncate">· {workTitle(work)}</span>}
        </span>
        {at !== null && <span className="text-faint text-meta w-14 flex-none text-right tabular-nums max-[700px]:ml-auto">{short(at, now)}</span>}
      </button>
    </li>
  )
}

// A row of a fold: ended or lapsed work, with what can be done about it.
function FoldWork({ w, children }: { w: WorkView; children: ReactNode }) {
  const now = useA((s) => s.now)
  const at = ms(w.work.endedAt) ?? ms(w.work.lapsedAt)
  return (
    <li className="flex min-h-10 items-center gap-2.5 py-1.5 pr-3 pl-4">
      <WorkMark mark={w.work.endedAs === 'done' ? 'finished' : null} />
      <span className="text-foreground max-w-[40%] flex-none truncate">{workTitle(w.work)}</span>
      {w.work.endedAs === 'dropped' && <span className="text-faint text-xs">dropped</span>}
      <span className="text-muted-foreground min-w-0 flex-1 truncate">
        {w.work.finishLine ?? workLine(w)}
        {w.made.length > 0 && <span className="text-faint"> · made {w.made.length}</span>}
      </span>
      {at !== null && <span className="text-faint text-meta flex-none tabular-nums max-[700px]:hidden">{short(at, now)}</span>}
      {children}
    </li>
  )
}

function Folds({ v }: { v: AreaView }) {
  const areas = useAreas()
  const id = v.area.id
  const folds = useA((s) => s.folds)
  const works = useA((s) => s.works)
  const rows = useA((s) => s.rows)
  const me = useA((s) => s.me)
  const now = useA((s) => s.now)
  const open = (f: Fold) => !!folds[`${id}:${f}`]
  const mine = useMemo(() => [...works.values()].filter((w) => w.work.areaId === id), [works, id])
  const done = mine.filter((w) => w.state === 'ended').sort((a, b) => (ms(b.work.endedAt) ?? 0) - (ms(a.work.endedAt) ?? 0))
  const lapsed = mine.filter((w) => w.state !== 'ended' && w.lapsed)
  const decided = useMemo(
    () => (folds[`${id}:decided`] ? decidedOf(rows, { me, now }, id) : []),
    [folds, rows, me, now, id],
  )
  const { foot } = v
  const part = (f: Fold, n: number, words: string) =>
    n > 0 && (
      <button key={f} type="button" className={FOOT} aria-expanded={open(f)} onClick={() => areas.toggleFold(`${id}:${f}`)}>
        {n} {words}
      </button>
    )
  const parts = [
    part('done', foot.done, 'done'),
    part('lapsed', foot.lapsed, 'lapsed'),
    part('decided', foot.decided, 'decided'),
    foot.sessions.total > 0 && (
      <button key="sessions" type="button" className={FOOT} onClick={() => areas.go({ screen: 'sessions', filter: { area: id } })}>
        {foot.sessions.total} {foot.sessions.total === 1 ? 'session' : 'sessions'}
        {foot.sessions.running > 0 && ` · ${foot.sessions.running} running`} ›
      </button>
    ),
  ].filter(Boolean)
  if (!parts.length) return null
  return (
    <footer className="mt-6" data-slot="areas-foot">
      <div className="text-muted-foreground text-meta flex flex-wrap items-center gap-x-2 gap-y-1 px-1">
        {parts.map((p, i) => (
          <span key={i} className="flex items-center gap-2">
            {i > 0 && <span aria-hidden>·</span>}
            {p}
          </span>
        ))}
      </div>
      {open('done') && done.length > 0 && (
        <Group label="Done">
          <ul className={GROUP}>
            {done.map((w) => (
              <FoldWork key={w.work.id} w={w}>
                <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => areas.reopen(w.work.id)}>
                  Reopen
                </Button>
              </FoldWork>
            ))}
          </ul>
        </Group>
      )}
      {open('lapsed') && lapsed.length > 0 && (
        <Group label="Lapsed">
          <ul className={GROUP}>
            {lapsed.map((w) => (
              <FoldWork key={w.work.id} w={w}>
                <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => areas.keep(w.work.id)}>
                  Keep
                </Button>
                <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => areas.drop(w.work.id)}>
                  Drop
                </Button>
              </FoldWork>
            ))}
          </ul>
        </Group>
      )}
      {open('decided') && decided.length > 0 && (
        <Group label="Decided">
          <ul className={GROUP}>
            {decided.map((op) => (
              <li key={op.id} className="flex min-h-10 items-center gap-2.5 py-1.5 pr-3 pl-4">
                <span className="text-foreground min-w-0 truncate">{opLine(op, rows)}</span>
                {op.why && <span className="text-muted-foreground min-w-0 flex-1 truncate max-[700px]:hidden">{op.why}</span>}
                <span className="text-faint text-meta ml-auto flex-none truncate pl-2">
                  {op.workId ? `${workTitle(rows.work.get(op.workId))} · ` : ''}
                  <span className="tabular-nums">{short(op.at, now)}</span>
                </span>
                <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => areas.undo(op.id)}>
                  Reopen
                </Button>
              </li>
            ))}
          </ul>
        </Group>
      )}
    </footer>
  )
}

export function Skeleton() {
  return (
    <div className="flex flex-col gap-6" aria-busy="true" aria-label="Loading">
      {[2, 4].map((n) => (
        <div key={n}>
          <div className="bg-foreground/10 mb-2 ml-1 h-2.5 w-16 animate-pulse rounded-full" />
          <div className={GROUP}>
            {Array.from({ length: n }, (_, i) => (
              <div key={i} className="flex h-11 items-center gap-3 px-4">
                <span className="bg-foreground/10 size-3 animate-pulse rounded-full" />
                <span className="bg-foreground/10 h-2.5 animate-pulse rounded-full" style={{ width: `${18 + ((i * 7 + n * 5) % 16)}%` }} />
                <span className="bg-foreground/5 h-2.5 animate-pulse rounded-full" style={{ width: `${30 + ((i * 11 + n * 3) % 22)}%` }} />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

// What the connection says, above the groups.
export function Notice() {
  const status = useA((s) => s.status)
  if (status === 'offline')
    return (
      <p role="status" className="bg-muted text-muted-foreground mb-4 rounded-md px-3 py-2">
        Offline. This is what was here when the connection went; what you say is kept and sent when it is back.
      </p>
    )
  if (status === 'outdated')
    return (
      <p role="alert" className="bg-muted text-foreground mb-4 flex items-center gap-3 rounded-md px-3 py-2">
        <span className="min-w-0 flex-1">This page is older than the server it talks to. Reload to go on.</span>
        <Button size="sm" variant="outline" onClick={() => location.reload()}>
          Reload
        </Button>
      </p>
    )
  return null
}

// Asks of this area answered since it was opened stay on the screen, folded to
// what was decided (design 025 section 5.4), until another area is opened.
function useClosedHere(area: string): NeedItem[] {
  const rows = useA((s) => s.rows)
  const now = useA((s) => s.now)
  const [opened, setOpened] = useState(() => ({ area, at: now - 1000 }))
  if (opened.area !== area) setOpened({ area, at: now - 1000 })
  return useMemo(() => {
    if (opened.area !== area) return []
    const sessionArea = (sid: string): string | undefined => {
      const s = rows.session.get(sid)
      if (!s) return undefined
      for (const a of rows.area.values()) if (a.sessionId === sid) return a.id
      if (s.workId) return rows.work.get(s.workId)?.areaId
      return s.parentSession ? sessionArea(s.parentSession) : undefined
    }
    const out: NeedItem[] = []
    for (const a of rows.ask.values()) {
      const where = a.areaId ?? (a.workId ? rows.work.get(a.workId)?.areaId : undefined)
      if (where === area && a.state !== 'open' && (ms(a.closedAt) ?? 0) >= opened.at) out.push({ from: 'org', ask: a })
    }
    for (const s of rows.session.values())
      for (const a of s.asks)
        if (a.status !== 'open' && (ms(a.closedAt) ?? 0) >= opened.at && sessionArea(s.id) === area) out.push({ from: 'session', session: s, ask: a })
    return out
  }, [rows, area, opened])
}

export function Stand({ area, back }: { area: string; back?: boolean }) {
  const areas = useAreas()
  const v = useA((s) => s.areas[area])
  const loaded = useA((s) => s.loaded)
  const sel = useA((s) => s.sel)
  const waiting = useA((s) => s.waiting)
  const now = useA((s) => s.now)
  const isNew = useA((s) => s.target?.to === 'new')
  const scroller = useRef<HTMLDivElement>(null)
  useBoxFocus(loaded ? area : null)
  const closed = useClosedHere(area)
  const rows = useA((s) => s.rows)

  // The selection moved by a key stays in sight.
  useEffect(() => {
    if (!sel) return
    scroller.current?.querySelector('[data-sel]')?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  const hover = { onPointerEnter: () => areas.setHover(true), onPointerLeave: () => areas.setHover(false) }
  const split = <T,>(list: T[], id: (x: T) => string) => ({
    shown: list.filter((x) => !waiting[id(x)]),
    held: list.filter((x) => waiting[id(x)]).map(id),
  })

  const header = (
    <header className={cn(HD, 'gap-3')}>
      {back && (
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground -ml-2" aria-label="Areas" onClick={() => areas.go({ screen: 'home' })}>
          {I.back}
        </Button>
      )}
      <h1 className="text-strong flex-none truncate font-semibold">{v?.area.name ?? (loaded ? 'Area' : '')}</h1>
      {v?.area.heldTo && <span className="text-muted-foreground min-w-0 flex-1 truncate max-[700px]:hidden">{v.area.heldTo}</span>}
      <span className="flex-1" />
      {v && (
        <>
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground max-[700px]:hidden"
            onClick={() => {
              areas.newWork()
              focusBox()
            }}
          >
            New work
          </Button>
          <MenuButton
            label={`${v.area.name}: more`}
            items={() => [
              { label: 'New work here', onSelect: () => (areas.newWork(), requestAnimationFrame(focusBox)) },
              { label: "Focus on this area's conversation", onSelect: () => areas.go({ screen: 'focus', area }) },
              { label: 'Mark all seen', onSelect: () => areas.markAllSeen(area) },
              'sep',
              { label: 'Sessions', onSelect: () => areas.go({ screen: 'sessions', filter: { area } }) },
              { label: 'Settings', onSelect: () => areas.go({ screen: 'settings', area }) },
            ]}
          />
        </>
      )}
    </header>
  )

  if (!v)
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col">
        {header}
        <div className={cn('min-h-0 flex-1 overflow-y-auto pt-6', MEASURE)}>
          <Notice />
          {loaded ? <p className="text-muted-foreground">This area is not here any more.</p> : <Skeleton />}
        </div>
      </div>
    )

  const needs = split(v.needs, needKey)
  const asks = closed.length ? orderNeeds([...needs.shown, ...closed], rows) : needs.shown
  const work = split(v.work, (w) => w.work.id)
  const made = split(v.made, (r) => r.id)
  const f = v.foot
  const empty = !v.needs.length && !v.work.length && !v.made.length && !f.done && !f.lapsed && !f.decided && !v.session

  // The first minute: only the box and one line.
  if (empty)
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col">
        {header}
        <div className={cn('flex min-h-0 flex-1 flex-col justify-center pb-[12vh]', MEASURE)}>
          <Notice />
          <h2 className="text-strong mb-4 text-center text-xl font-semibold tracking-tight">What are you working on?</h2>
          <Box focus />
          <p className="text-muted-foreground mt-3 text-center">It will be kept, worked on, and brought back when it needs you.</p>
        </div>
      </div>
    )

  const since = v.since
  const sinceParts = since
    ? [
        since.finished && `${since.finished} finished`,
        since.made && `${since.made} made`,
        since.asked && `${since.asked} ${since.asked === 1 ? 'needs' : 'need'} you`,
        since.decided && `${since.decided} decided`,
      ].filter(Boolean)
    : []

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col" data-slot="areas-stand">
      {header}
      <div ref={scroller} className={cn('min-h-0 flex-1 overflow-y-auto pt-5 pb-6', MEASURE)}>
        <Notice />
        {since && (
          <p className="text-muted-foreground text-meta mb-5 px-1" data-slot="areas-since">
            Since {long(since.at, now)} · {sinceParts.join(' · ')}
          </p>
        )}

        {(v.needs.length > 0 || closed.length > 0) && (
          <Group label="Needs you" count={v.counts.needs || undefined}>
            <NewLine ids={needs.held} />
            <ul className="flex flex-col gap-2" {...hover}>
              {asks.map((n, i) =>
                v.needs.includes(n) ? (
                  <AskCard key={needKey(n)} item={n} selected={sel?.kind === 'ask' && sel.id === needKey(n)} tab={!sel && i === 0} />
                ) : (
                  <AskFolded key={needKey(n)} item={n} />
                ),
              )}
            </ul>
          </Group>
        )}

        {v.work.length > 0 && (
          <Group label="Work" count={v.work.length}>
            <NewLine ids={work.held} />
            <ul className={GROUP} {...hover}>
              {work.shown.map((w, i) => (
                <WorkRow
                  key={w.work.id}
                  w={w}
                  selected={sel?.kind === 'work' && sel.id === w.work.id}
                  tab={!sel && !v.needs.length && i === 0}
                />
              ))}
            </ul>
          </Group>
        )}

        {v.made.length > 0 && (
          <Group label="Made" aside={v.madeTotal > v.made.length ? <span className="text-faint">{v.made.length} of {v.madeTotal}</span> : undefined}>
            <NewLine ids={made.held} />
            <ul className={GROUP} {...hover}>
              {made.shown.map((r) => (
                <MadeRow key={r.id} r={r} unseen={v.unseen.has(r.id)} selected={sel?.kind === 'result' && sel.id === r.id} />
              ))}
            </ul>
          </Group>
        )}

        {!v.needs.length && !v.work.length && !isNew && (
          <p className="text-muted-foreground px-1">Nothing is open here. Say what should be worked on.</p>
        )}

        <Folds v={v} />
      </div>
      <div className={COMPOSER}>
        <Box />
      </div>
    </div>
  )
}
