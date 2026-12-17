import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { useA, useAreas, useMedia, useSecond } from '../areas-hooks'
import { buildIndex, type AreaRows } from '../store/area-rows'
import { workTitle } from '../store/area-views'
import type { Location, SessionsFilter } from '../store/location'
import {
  SESSION_STATES,
  SINCE,
  STATE_WORD,
  countLines,
  filterLines,
  filterOf,
  groupByDay,
  ranText,
  sessionLines,
  startedText,
  summaryOf,
  type SessionCounts,
  type SessionLine,
} from '../store/session-lines'
import { I } from './icons'
import { KeyHints } from './KeyHints'
import { HD } from './pane-classes'
import { SessionMark, SessionStateCell } from './SessionMark'
import { SessionPane } from './SessionPane'

// The in-depth view (design 025 section 5.6): every session that ever ran,
// as a table, the way a developer's tools show requests. Entered on purpose
// (`g s`, a sessions count, a menu) and left with Esc. It runs edge to edge,
// filters by area, work, state and time in the address, and opens a session
// beside the table in today's conversation component.

type Loc = Extract<Location, { screen: 'sessions' }>

const WIDE = '(min-width: 700px)'
// Monospace where the eye compares: times, durations, ids, counts.
const MONO = 'font-mono text-[12px] tabular-nums tracking-tight'

export function Sessions({ loc }: { loc: Loc }) {
  const areas = useAreas()
  const rows = useA((s) => s.rows)
  const now = useA((s) => s.now)
  const doing = useA((s) => s.doing)
  const order = useA((s) => s.order)
  const wide = useMedia(WIDE)
  const loaded = useA((s) => s.loaded)

  const all = useMemo(() => sessionLines(rows, buildIndex(rows, areas.me), now, doing), [rows, areas.me, now, doing])
  const f = filterOf(loc.filter)
  const shown = useMemo(() => filterLines(all, f, now), [all, f.area, f.work, f.state, f.since, now]) // eslint-disable-line react-hooks/exhaustive-deps
  const days = useMemo(() => groupByDay(shown, now), [shown, now])
  const counts = useMemo(() => countLines(shown), [shown])
  const running = shown.some((l) => l.state === 'running')
  const sec = useSecond(running)

  const open = loc.session ?? null
  const openLine = open ? all.find((l) => l.key === open) : undefined
  const go = (filter: SessionsFilter, session?: string | null) =>
    areas.go({ screen: 'sessions', filter, ...(session ? { session } : {}) }, { replace: true })
  const setFilter = (p: Partial<SessionsFilter>) => {
    const next: SessionsFilter = { ...loc.filter, ...p }
    for (const k of Object.keys(next) as (keyof SessionsFilter)[]) if (!next[k]) delete next[k]
    // A work of another area is dropped with the area.
    if (p.area && next.work && rows.work.get(next.work)?.areaId !== p.area) delete next.work
    go(next, open)
  }
  const openRow = (sid: string | null) => areas.go({ screen: 'sessions', filter: loc.filter, ...(sid ? { session: sid } : {}) }, { replace: !!open && !!sid })

  // j and k move a cursor through the rows; Enter opens the row under it.
  const flat = useMemo(() => days.flatMap((d) => d.lines), [days])
  const [cursor, setCursor] = useState<string | null>(open)
  const cursorRef = useRef(cursor)
  useEffect(() => {
    cursorRef.current = cursor
  }, [cursor])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (!t || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable) return
      if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('[role=menu],[role=dialog]')) return
      const at = flat.findIndex((l) => l.key === cursorRef.current)
      const step = e.key === 'j' || e.key === 'ArrowDown' ? 1 : e.key === 'k' || e.key === 'ArrowUp' ? -1 : 0
      if (step) {
        const next = flat[Math.min(flat.length - 1, Math.max(0, at < 0 ? 0 : at + step))]
        if (!next) return
        e.preventDefault()
        setCursor(next.key)
        document.querySelector(`[data-row="${CSS.escape(next.key)}"]`)?.scrollIntoView({ block: 'nearest' })
        // With a session open, the cursor opens what it lands on.
        if (open && next.session !== open) openRow(next.session)
        return
      }
      if (e.key === 'Enter' && !t.closest('button,a,[role=menuitem]')) {
        const l = flat[at]
        if (!l) return
        e.preventDefault()
        openRow(l.session)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const paneOnly = !wide && !!open
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col" data-slot="sessions">
      <header className={cn(HD, 'gap-3 pl-3')}>
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Back" onClick={() => areas.leave()}>
          {I.back}
        </Button>
        <h1 className="text-strong flex-none font-semibold">Sessions</h1>
        <Filters loc={loc} order={order} lines={all} setFilter={setFilter} clear={() => go({}, open)} className="max-[700px]:hidden" />
        <span className="flex-1" />
        <KeyHints
          className="pr-2 max-[960px]:hidden"
          hints={[
            [['J', 'K'], 'move'],
            [['↵'], 'open'],
            [['Esc'], open ? 'close' : 'back'],
          ]}
        />
      </header>
      {!wide && !paneOnly && (
        <div className="flex h-11 flex-none items-center overflow-x-auto border-b px-3">
          <Filters loc={loc} order={order} lines={all} setFilter={setFilter} clear={() => go({}, open)} />
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        {!paneOnly && (
          <section
            aria-label="Sessions"
            className={cn('flex min-h-0 min-w-0 flex-col', open ? 'w-[min(50%,780px)] flex-none border-r max-[1100px]:w-[46%]' : 'flex-1')}
          >
            {loaded && all.length > 0 && <Summary counts={counts} />}
            <div className="min-h-0 flex-1 overflow-y-auto" data-slot="sessions-scroll">
              {!loaded ? (
                <Loading />
              ) : wide ? (
                <Table days={days} rows={rows} open={open} cursor={cursor} sec={sec} now={now} onOpen={(l) => (setCursor(l.key), openRow(l.session))} />
              ) : (
                <List days={days} rows={rows} open={open} sec={sec} now={now} onOpen={(l) => (setCursor(l.key), openRow(l.session))} />
              )}
              {loaded && all.length === 0 && (
                <div className="px-6 py-16 text-center">
                  <div className="text-strong font-medium">No sessions yet</div>
                  <div className="text-muted-foreground text-meta mt-1">Every session an area runs for its work shows here.</div>
                </div>
              )}
              {loaded && all.length > 0 && shown.length === 0 && (
                <div className="text-muted-foreground px-6 py-16 text-center">
                  No session matches these filters.{' '}
                  <button type="button" className="text-foreground underline underline-offset-2" onClick={() => go({}, open)}>
                    Clear them
                  </button>
                </div>
              )}
            </div>
            {loaded && all.length > 0 && <Total counts={counts} all={all.length} />}
          </section>
        )}
        {open && <SessionPane sid={open} area={openLine?.area ?? null} back={!wide} onClose={() => openRow(null)} />}
      </div>
    </div>
  )
}

// ---- the filters, kept in the address ----

function Filters({
  loc,
  order,
  lines,
  setFilter,
  clear,
  className,
}: {
  loc: Loc
  order: string[]
  lines: SessionLine[]
  setFilter: (p: Partial<SessionsFilter>) => void
  clear: () => void
  className?: string
}) {
  const rows = useA((s) => s.rows)
  const f = loc.filter
  const areaName = (id?: string) => (id ? (rows.area.get(id)?.name ?? 'Unknown area') : null)
  // The work that has sessions, in the chosen area.
  const works = useMemo(() => {
    const seen = new Map<string, number>()
    for (const l of lines) if (l.work && (!f.area || l.area === f.area)) seen.set(l.work, (seen.get(l.work) ?? 0) + 1)
    return [...seen].map(([id, n]) => ({ id, n, title: workTitle(rows.work.get(id)) })).sort((a, b) => a.title.localeCompare(b.title))
  }, [lines, rows, f.area])
  const states = useMemo(() => countLines(lines).state, [lines])
  const any = !!(f.area || f.work || f.state || f.since)
  return (
    <div className={cn('flex min-w-0 items-center gap-1.5', className)} role="group" aria-label="Filters">
      <Pick
        name="Area"
        value={f.area ?? ''}
        shown={areaName(f.area)}
        options={[{ id: '', label: 'All areas' }, ...order.map((id) => ({ id, label: rows.area.get(id)?.name ?? id }))]}
        onPick={(v) => setFilter({ area: v || undefined })}
      />
      <Pick
        name="Work"
        value={f.work ?? ''}
        shown={f.work ? workTitle(rows.work.get(f.work)) : null}
        options={[{ id: '', label: 'All work' }, ...works.map((w) => ({ id: w.id, label: w.title, n: w.n }))]}
        onPick={(v) => setFilter({ work: v || undefined })}
      />
      <Pick
        name="State"
        value={f.state ?? ''}
        shown={f.state && f.state in STATE_WORD ? STATE_WORD[f.state as keyof typeof STATE_WORD] : null}
        options={[{ id: '', label: 'Any state' }, ...SESSION_STATES.map((s) => ({ id: s, label: STATE_WORD[s], n: states[s], mark: <SessionMark state={s} /> }))]}
        onPick={(v) => setFilter({ state: v || undefined })}
      />
      <Pick
        name="Time"
        value={f.since ?? ''}
        shown={SINCE.find((s) => s.id === f.since)?.label ?? null}
        options={[{ id: '', label: 'Any time' }, ...SINCE.map((s) => ({ id: s.id, label: s.label }))]}
        onPick={(v) => setFilter({ since: v || undefined })}
      />
      {any && (
        <Button variant="ghost" size="sm" className="text-muted-foreground h-7 px-2" onClick={clear}>
          Clear
        </Button>
      )}
    </div>
  )
}

function Pick({
  name,
  value,
  shown,
  options,
  onPick,
}: {
  name: string
  value: string
  shown: string | null
  options: { id: string; label: string; n?: number; mark?: ReactNode }[]
  onPick: (v: string) => void
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            'text-meta hover:bg-accent inline-flex h-7 max-w-56 flex-none items-center gap-1 rounded-md border px-2 whitespace-nowrap',
            shown ? 'border-foreground/25 bg-accent/60 text-strong' : 'text-muted-foreground border-dashed',
          )}
          data-filter={name.toLowerCase()}
        >
          <span className={cn(shown && 'text-muted-foreground')}>{name}</span>
          {shown && <span className="min-w-0 truncate font-medium">{shown}</span>}
          <span className="text-faint -mr-0.5 inline-flex">{I.chev}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[60vh] min-w-52 overflow-y-auto">
        <DropdownMenuLabel className="text-faint text-xs font-normal">{name}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={value} onValueChange={onPick}>
          {options.map((o) => (
            <DropdownMenuRadioItem key={o.id} value={o.id} className="gap-2">
              {o.mark}
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
              {o.n !== undefined && <span className={cn('text-faint ml-3', MONO)}>{o.n}</span>}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// ---- the counts above the table, the total at its foot ----

// Rows of the table's height, pulsing, while the sessions load.
function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="flex h-10 items-center gap-4 border-b px-4">
          <span className="bg-foreground/10 size-3 flex-none animate-pulse rounded-full" />
          <span className="bg-foreground/10 h-2.5 animate-pulse rounded-full" style={{ width: `${16 + ((i * 7) % 14)}%` }} />
          <span className="bg-foreground/5 h-2.5 animate-pulse rounded-full" style={{ width: `${12 + ((i * 5) % 10)}%` }} />
          <span className="bg-foreground/5 h-2.5 animate-pulse rounded-full" style={{ width: `${22 + ((i * 11) % 18)}%` }} />
        </div>
      ))}
    </div>
  )
}

function Summary({ counts }: { counts: SessionCounts }) {
  const parts = summaryOf(counts).split(' · ')
  return (
    <div className="bg-muted/40 flex h-9 flex-none items-center gap-3 overflow-x-auto border-b px-4 whitespace-nowrap" data-slot="sessions-summary" aria-live="polite">
      {parts.map((p) => {
        const state = SESSION_STATES.find((s) => p.endsWith(STATE_WORD[s]))
        const n = Number(p.split(' ')[0])
        return (
          <span key={p} className={cn('inline-flex items-center gap-1.5', n === 0 && 'opacity-45')}>
            {state && <SessionMark state={state} />}
            <span className={cn(MONO, 'text-strong')}>{p.split(' ')[0]}</span>
            <span className="text-muted-foreground text-meta">{p.split(' ').slice(1).join(' ')}</span>
          </span>
        )
      })}
    </div>
  )
}

function Total({ counts, all }: { counts: SessionCounts; all: number }) {
  const shown = counts.sessions + counts.helpers + counts.subagents
  return (
    <div className={cn('text-muted-foreground bg-muted/40 flex h-8 flex-none items-center gap-2 border-t px-4 whitespace-nowrap', MONO)} data-slot="sessions-total">
      <span className="text-strong">{shown}</span>
      <span className="min-w-0 truncate">
        {shown === 1 ? 'row' : 'rows'}: {counts.sessions} {counts.sessions === 1 ? 'session' : 'sessions'} · {counts.helpers} {counts.helpers === 1 ? 'helper' : 'helpers'} · {counts.subagents}{' '}
        {counts.subagents === 1 ? 'sub-agent' : 'sub-agents'}
      </span>
      {shown < all && <span className="text-faint ml-auto flex-none pl-3">of {all}</span>}
    </div>
  )
}

// ---- the table ----

interface RowsProps {
  days: ReturnType<typeof groupByDay>
  rows: AreaRows
  open: string | null
  sec: number
  now: number
  onOpen: (l: SessionLine) => void
}

// Whether a nested row is the last of its parent's: its branch ends.
const lastOfParent = (lines: SessionLine[], i: number) => {
  const l = lines[i]
  for (let j = i + 1; j < lines.length; j++) {
    if (lines[j].depth < l.depth) return true
    if (lines[j].depth === l.depth) return lines[j].parent !== l.parent
  }
  return true
}

const TH = 'text-faint h-8 px-2 text-left text-[11px] font-medium tracking-wide uppercase whitespace-nowrap'

// The columns the width has room for. With a session open beside it, the
// table keeps what tells rows apart: the state, the session, how long it ran.
interface Cols {
  word: boolean
  work: boolean
  area: boolean
  started: boolean
  last: boolean
}

function useCols(open: boolean): Cols {
  const big = useMedia('(min-width: 1200px)')
  const mid = useMedia('(min-width: 960px)')
  return open ? { word: big, work: false, area: false, started: false, last: big } : { word: true, work: big, area: true, started: mid, last: true }
}

function Table({ days, rows, open, cursor, sec, now, onOpen }: RowsProps & { cursor: string | null }) {
  const c = useCols(!!open)
  const span = 3 + +c.work + +c.area + +c.started + +c.last
  return (
    <table className="w-full table-fixed border-separate border-spacing-0" data-slot="sessions-table">
      <colgroup>
        <col className={c.word ? 'w-[150px]' : 'w-[44px]'} />
        <col className={c.work ? 'w-[27%]' : c.last ? 'w-[36%]' : undefined} />
        {c.work && <col className="w-[16%]" />}
        {c.area && <col className="w-[92px]" />}
        {c.started && <col className="w-[92px]" />}
        <col className="w-[80px]" />
        {c.last && <col />}
      </colgroup>
      <thead className="bg-background sticky top-0 z-10 [&_th]:border-b">
        <tr>
          <th scope="col" className={cn(TH, 'pl-4')}>
            {c.word ? 'State' : <span className="sr-only">State</span>}
          </th>
          <th scope="col" className={TH}>
            Session
          </th>
          {c.work && (
            <th scope="col" className={TH}>
              Work
            </th>
          )}
          {c.area && (
            <th scope="col" className={TH}>
              Area
            </th>
          )}
          {c.started && (
            <th scope="col" className={TH}>
              Started
            </th>
          )}
          <th scope="col" className={cn(TH, 'pr-3 text-right')}>
            Ran
          </th>
          {c.last && (
            <th scope="col" className={cn(TH, 'pr-4')}>
              Last line
            </th>
          )}
        </tr>
      </thead>
      {days.map((d) => (
        <tbody key={d.days}>
          <tr>
            <th scope="colgroup" colSpan={span} className="bg-muted/70 text-muted-foreground sticky top-8 z-[5] h-7 border-b px-4 text-left text-[11px] font-semibold tracking-wide uppercase">
              {d.label}
              <span className={cn('text-faint ml-2 font-normal normal-case', MONO)}>{d.lines.filter((l) => l.match).length}</span>
            </th>
          </tr>
          {d.lines.map((l, i) => (
            <TableRow
              key={l.key}
              l={l}
              last={lastOfParent(d.lines, i)}
              rows={rows}
              c={c}
              open={open === l.session && (!l.sub || open === l.key)}
              cursor={cursor === l.key}
              sec={sec}
              now={now}
              onOpen={onOpen}
            />
          ))}
        </tbody>
      ))}
    </table>
  )
}

const TD = 'h-8 border-b border-border/60 px-2 align-middle'

function TableRow({
  l,
  last,
  rows,
  c,
  open,
  cursor,
  sec,
  now,
  onOpen,
}: {
  l: SessionLine
  last: boolean
  rows: RowsProps['rows']
  c: Cols
  open: boolean
  cursor: boolean
  sec: number
  now: number
  onOpen: (l: SessionLine) => void
}) {
  const work = l.work ? rows.work.get(l.work) : undefined
  const area = l.area ? rows.area.get(l.area) : undefined
  return (
    <tr
      data-row={l.key}
      data-state={l.state}
      aria-selected={open}
      tabIndex={-1}
      onClick={() => onOpen(l)}
      className={cn(
        'group cursor-default',
        open ? 'bg-accent' : 'hover:bg-muted/60',
        cursor && !open && 'bg-muted/50 shadow-[inset_2px_0_0_var(--ring)]',
        open && 'shadow-[inset_2px_0_0_var(--foreground)]',
        !l.match && 'opacity-45',
      )}
    >
      <td className={cn(TD, 'pl-4')} title={c.word ? undefined : STATE_WORD[l.state]}>
        {c.word ? (
          <SessionStateCell state={l.state} />
        ) : (
          <>
            <SessionMark state={l.state} />
            <span className="sr-only">{STATE_WORD[l.state]}</span>
          </>
        )}
      </td>
      <td className={TD}>
        <span className="flex min-w-0 items-center" style={{ paddingLeft: l.depth ? (l.depth - 1) * 14 : 0 }}>
          {l.depth > 0 && <span className={cn('text-faint/80 mr-1.5 flex-none select-none', MONO)}>{last ? '└─' : '├─'}</span>}
          <button
            type="button"
            className={cn('min-w-0 truncate text-left outline-none focus-visible:underline', l.depth ? 'text-foreground' : 'text-strong font-medium')}
            title={l.title}
            onClick={(e) => (e.stopPropagation(), onOpen(l))}
          >
            {l.title}
          </button>
          {l.part !== 'work' && <PartTag part={l.part} />}
        </span>
      </td>
      {c.work && (
        <td className={cn(TD, 'text-muted-foreground truncate')} title={work ? workTitle(work) : undefined}>
          {work ? workTitle(work) : <span className="text-faint">·</span>}
        </td>
      )}
      {c.area && <td className={cn(TD, 'text-muted-foreground truncate')}>{area?.name ?? <span className="text-faint">·</span>}</td>}
      {c.started && <td className={cn(TD, 'text-muted-foreground', MONO)}>{startedText(l.started, now)}</td>}
      <td className={cn(TD, 'pr-3 text-right', MONO, l.ended ? 'text-muted-foreground' : 'text-strong')}>{ranText(l, l.ended ? now : sec)}</td>
      {c.last && (
        <td className={cn(TD, 'pr-4')}>
          <LastLine l={l} />
        </td>
      )}
    </tr>
  )
}

function PartTag({ part }: { part: SessionLine['part'] }) {
  const word = part === 'subagent' ? 'sub-agent' : part === 'area' ? 'area' : part === 'helper' ? 'helper' : null
  if (!word) return null
  return <span className="text-faint ml-2 flex-none rounded-[3px] border px-1 font-mono text-[10px] leading-4">{word}</span>
}

// The last line: what a running session is doing now (code in backticks set
// as code), or the last thing it said.
function LastLine({ l, className }: { l: SessionLine; className?: string }) {
  const live = l.state === 'running'
  return (
    <span
      className={cn(
        'block min-w-0 truncate',
        live ? 'text-foreground' : l.state === 'failed' ? 'text-status-error' : l.state === 'stuck' || l.state === 'asking' ? 'text-status-pending' : 'text-muted-foreground',
        className,
      )}
      title={l.line}
    >
      {live && <span className="mr-1 text-[var(--live,#1264A3)]">›</span>}
      {code(l.line)}
    </span>
  )
}

const code = (text: string) =>
  text.split(/(`[^`]+`)/).map((p, i) =>
    p.startsWith('`') && p.endsWith('`') && p.length > 2 ? (
      <code key={i} className="bg-muted rounded-[3px] px-1 font-mono text-[11.5px]">
        {p.slice(1, -1)}
      </code>
    ) : (
      <Fragment key={i}>{p}</Fragment>
    ),
  )

// ---- under 700 px: two lines a row ----

function List({ days, rows, open, sec, now, onOpen }: RowsProps) {
  return (
    <div data-slot="sessions-list">
      {days.map((d) => (
        <section key={d.days} aria-label={d.label}>
          <h2 className="bg-muted/70 text-muted-foreground sticky top-0 z-[5] flex h-7 items-center border-b px-3 text-[11px] font-semibold tracking-wide uppercase">
            {d.label}
          </h2>
          <ul>
            {d.lines.map((l) => {
              const area = l.area ? rows.area.get(l.area) : undefined
              return (
                <li key={l.key} data-row={l.key} className={cn('border-border/60 border-b', !l.match && 'opacity-45', open === l.key && 'bg-accent')}>
                  <button type="button" className="block w-full py-2 pr-3 text-left" style={{ paddingLeft: 12 + l.depth * 16 }} onClick={() => onOpen(l)}>
                    <span className="flex items-center gap-2">
                      <SessionMark state={l.state} />
                      <span className={cn('min-w-0 flex-1 truncate', l.depth ? 'text-foreground' : 'text-strong font-medium')}>{l.title}</span>
                      {l.part !== 'work' && <PartTag part={l.part} />}
                      <span className={cn('text-muted-foreground flex-none', MONO)}>{ranText(l, l.ended ? now : sec)}</span>
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 pl-5.5">
                      <span className={cn('text-faint flex-none', MONO)}>{startedText(l.started, now)}</span>
                      <span className="text-faint flex-none">·</span>
                      <span className="text-faint max-w-32 flex-none truncate">{area?.name ?? ''}</span>
                      <span className="text-faint flex-none">·</span>
                      <LastLine l={l} className="text-meta" />
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}
