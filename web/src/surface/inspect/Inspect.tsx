import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  createClient,
  memoryStorage,
  type Client,
} from '@opencomputer/sdk/computer'
import type {
  InspectComputer,
  InspectSession,
  InspectUsage,
} from '@/api/schemas'
import { cn } from '@/lib/utils'
import '@/index.css'
import type { Host } from '../host'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  linesOf,
  openCalls,
  show,
  splitSecrets,
  toolsUsed,
  type Line,
} from './lines'
import {
  childrenOf,
  computerOf,
  eventsOf,
  listSessions,
  sessionOf,
  usageOf,
} from './reads'
import {
  leaveInspect,
  moveInspect,
  readRoute,
  TABS,
  writeRoute,
  type InspectRoute,
  type Tab,
} from './route'
import { useLog, type Log } from './use-log'

// Inspect (work 026, 4.4 and 4.5): every thread that ever ran, the latest
// first, and the open one raw: its whole log as a terminal draws it, its
// setup, and its computer. Always the whole window, always the warm dark,
// mono and dense. Steer and interrupt are allowed here; answering, Done,
// moving and deleting are the app's.

type State =
  | 'running'
  | 'needs you'
  | 'failed'
  | 'done'
  | 'idle'
  | 'asleep'
  | 'archived'
const STATES: State[] = [
  'running',
  'needs you',
  'failed',
  'done',
  'idle',
  'asleep',
  'archived',
]

function stateOf(s: InspectSession): State {
  if (s.status === 'waiting' || s.asks.some((a) => a.status === 'open'))
    return 'needs you'
  if (s.status === 'running' || s.status === 'starting') return 'running'
  if (s.lastTurn?.status === 'failed') return 'failed'
  // Marked Done in the app; rows before the migration carry no `doneAt`.
  if (s.doneAt) return 'done'
  if (s.archived) return 'archived'
  if (s.status === 'suspended') return 'asleep'
  return 'idle'
}

// The marks of 4.5: needs you a filled dot, working a ring, finished a tick.
const MARK: Record<State, string> = {
  running: '○',
  'needs you': '●',
  failed: '✕',
  done: '✓',
  idle: '·',
  asleep: '·',
  archived: '·',
}
const TONE: Record<State, string> = {
  running: 'text-live',
  'needs you': 'text-status-pending',
  failed: 'text-status-error',
  done: 'text-muted-foreground',
  idle: 'text-faint',
  asleep: 'text-faint',
  archived: 'text-faint',
}

function ago(iso: string, now: number): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  if (s < 86400 * 365) return `${Math.floor(s / 86400)}d`
  return `${Math.floor(s / (86400 * 365))}y`
}

const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement &&
  (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable)

const fmt = (n: number) => n.toLocaleString('en-US')

export default function Inspect({ host, base }: { host: Host; base: string }) {
  // Its own client, the surface's is not mounted here: the live tail, the
  // feed's row changes, steering and interrupting.
  const [client, setClient] = useState<Client | null>(null)
  useEffect(() => {
    const made = createClient({
      principal: host.principal,
      fetch: (path, init) => host.api.fetch(path, init),
      connect: () => host.connect(),
      storage: memoryStorage(),
    })
    // The client is an external system made here and closed in the cleanup.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setClient(made)
    return () => made.close()
  }, [host])

  const [route, setRoute] = useState<InspectRoute>(() =>
    readRoute(base, location.pathname, location.search),
  )
  useEffect(() => {
    const on = () =>
      setRoute(readRoute(base, location.pathname, location.search))
    addEventListener('popstate', on)
    return () => removeEventListener('popstate', on)
  }, [base])
  const go = useCallback(
    (r: InspectRoute) => {
      moveInspect(base, r)
      setRoute(r)
    },
    [base],
  )

  const list = useSessions(host, client)
  const [query, setQuery] = useState('')
  const [only, setOnly] = useState<State | ''>('')
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (list.sessions ?? []).filter(
      (s) =>
        (!only || stateOf(s) === only) &&
        (!q || `${s.title} ${s.id} ${stateOf(s)}`.toLowerCase().includes(q)),
    )
  }, [list.sessions, query, only])
  const byId = useMemo(
    () => new Map((list.sessions ?? []).map((s) => [s.id, s])),
    [list.sessions],
  )
  const open = route.thread ?? list.sessions?.[0]?.id ?? null

  // Escape goes back to where the person was; in a field, it leaves the field.
  // J and K move in the list.
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        if (typing(e.target)) (e.target as HTMLElement).blur()
        else leaveInspect(base)
        return
      }
      if (typing(e.target) || (e.key !== 'j' && e.key !== 'k')) return
      e.preventDefault()
      const at = shown.findIndex((s) => s.id === open)
      const next =
        shown[
          Math.max(0, Math.min(shown.length - 1, at + (e.key === 'j' ? 1 : -1)))
        ]
      if (next) {
        go({ thread: next.id, tab: route.tab, seq: null, call: null })
        listRef.current
          ?.querySelector(`[data-id="${CSS.escape(next.id)}"]`)
          ?.scrollIntoView({ block: 'nearest' })
      }
    }
    addEventListener('keydown', on)
    return () => removeEventListener('keydown', on)
  }, [base, shown, open, go, route.tab])

  useEffect(() => {
    document.title = 'Inspect · OpenComputer'
  }, [])
  // The list's "last" column, kept current.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

  return (
    <div className="surface inspect dark bg-background text-foreground fixed inset-0 flex h-dvh overflow-hidden font-mono text-[12.5px] leading-5 antialiased max-[700px]:flex-col">
      {/* On a phone the list is a strip above the thread. */}
      <aside className="bg-terminal flex w-[460px] flex-none flex-col border-r max-[900px]:w-[340px] max-[700px]:max-h-[30dvh] max-[700px]:w-full max-[700px]:border-r-0 max-[700px]:border-b">
        <div className="flex h-10 flex-none items-center gap-3 border-b px-3">
          <button
            type="button"
            className="text-muted-foreground hover:text-strong"
            title="Back to where you were (esc)"
            onClick={() => leaveInspect(base)}
          >
            ← back
          </button>
          <b className="text-strong font-medium">Inspect</b>
          <span className="text-faint truncate">
            {list.sessions
              ? `${list.sessions.length}${list.more ? '+' : ''} threads, latest first`
              : list.error
                ? 'could not list the threads'
                : 'listing…'}
          </span>
          <span className="flex-1" />
          <button
            type="button"
            className="text-faint hover:text-strong"
            title="List again: the order is fixed when the list loads"
            onClick={list.reload}
          >
            ↻
          </button>
        </div>
        <div className="flex flex-none gap-2 border-b px-3 py-2">
          <input
            className="bg-panel-2 placeholder:text-faint focus:border-live min-w-0 flex-1 rounded-sm border px-2 py-0.5 outline-none"
            placeholder="filter by name or state…"
            aria-label="Filter threads"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            className="bg-panel-2 text-muted-foreground rounded-sm border px-1 py-0.5 outline-none"
            aria-label="State"
            value={only}
            onChange={(e) => setOnly(e.target.value as State | '')}
          >
            <option value="">any state</option>
            {STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
        <div className="text-faint grid flex-none grid-cols-[88px_1fr_60px] gap-2 border-b px-3 py-1">
          <span>state</span>
          <span>thread</span>
          <span className="text-right">last</span>
        </div>
        <div
          className="min-h-0 flex-1 overflow-y-auto"
          ref={listRef}
          data-slot="inspect-list"
        >
          {shown.map((s) => {
            const st = stateOf(s)
            const parent = s.parentSession
              ? (byId.get(s.parentSession)?.title ?? s.parentSession)
              : null
            return (
              <a
                key={s.id}
                data-id={s.id}
                href={writeRoute(
                  base,
                  { thread: s.id, tab: route.tab, seq: null, call: null },
                  location.search,
                )}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey) return
                  e.preventDefault()
                  go({ thread: s.id, tab: route.tab, seq: null, call: null })
                }}
                className={cn(
                  'hover:bg-hover grid grid-cols-[88px_1fr_60px] gap-2 px-3 py-0.5',
                  s.id === open && 'bg-panel-2',
                )}
              >
                <span className={cn('truncate', TONE[st])}>
                  {MARK[st]} {st}
                </span>
                <span
                  className="min-w-0 truncate"
                  title={parent ? `started by ${parent}` : undefined}
                >
                  {parent && (
                    <span className="text-faint">
                      {parent.length > 24 ? `${parent.slice(0, 23)}…` : parent}{' '}
                      ›{' '}
                    </span>
                  )}
                  <span
                    className={cn(
                      s.id === open ? 'text-strong' : 'text-foreground',
                    )}
                  >
                    {s.title || s.id}
                  </span>
                </span>
                <span className="text-faint text-right">
                  {ago(s.lastActiveAt, now)}
                </span>
              </a>
            )
          })}
          {list.sessions && shown.length === 0 && (
            <div className="text-faint px-3 py-2">no threads match</div>
          )}
          {list.error && (
            <div className="text-status-error px-3 py-2">{list.error}</div>
          )}
        </div>
      </aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {client && open ? (
          <Thread
            key={open}
            host={host}
            client={client}
            base={base}
            sid={open}
            row={byId.get(open) ?? null}
            byId={byId}
            route={{ ...route, thread: open }}
            go={go}
          />
        ) : (
          <div className="text-faint p-4">
            {list.sessions ? 'no threads yet' : ''}
          </div>
        )}
      </main>
    </div>
  )
}

// The threads above `s`, the top first; one the list does not hold by its
// id, and the walk stops there.
function pathOf(
  s: InspectSession | null,
  byId: Map<string, InspectSession>,
): { id: string; title: string }[] {
  const out: { id: string; title: string }[] = []
  let id = s?.parentSession ?? null
  for (let i = 0; i < 20 && id; i++) {
    const up = byId.get(id)
    out.unshift({ id, title: up?.title || id })
    id = up?.parentSession ?? null
  }
  return out
}

// The list: read once, its order fixed; the feed's changes to a row land in place.
function useSessions(host: Host, client: Client | null) {
  const [sessions, setSessions] = useState<InspectSession[] | null>(null)
  const [more, setMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [n, setN] = useState(0)
  useEffect(() => {
    const ac = new AbortController()
    listSessions(host, { signal: ac.signal }).then(
      (r) => {
        setSessions(r.sessions)
        setMore(r.more)
        setError(null)
      },
      (e: unknown) => {
        if (!ac.signal.aborted)
          setError(e instanceof Error ? e.message : String(e))
      },
    )
    return () => ac.abort()
  }, [host, n])
  useEffect(() => {
    if (!client) return
    return client.feed(['session']).subscribe((f) => {
      const rows = new Map<string, Partial<InspectSession>>()
      for (const r of f.rows)
        if (r.kind === 'session')
          rows.set(r.id, r as unknown as Partial<InspectSession>)
      if (!rows.size) return
      setSessions((list) =>
        list
          ? list.map((s) => {
              const r = rows.get(s.id)
              return r ? { ...s, ...r } : s
            })
          : list,
      )
    })
  }, [client])
  return {
    sessions,
    more,
    error,
    reload: () => setN((x) => x + 1),
  }
}

function Thread({
  host,
  client,
  base,
  sid,
  row: listed,
  byId,
  route,
  go,
}: {
  host: Host
  client: Client
  base: string
  sid: string
  row: InspectSession | null
  byId: Map<string, InspectSession>
  route: InspectRoute
  go: (r: InspectRoute) => void
}) {
  // A thread the list does not hold (a deep link past its pages): read alone.
  const [alone, setAlone] = useState<InspectSession | null>(null)
  useEffect(() => {
    if (listed) return
    const ac = new AbortController()
    sessionOf(host, sid, ac.signal).then(setAlone, () => {})
    return () => ac.abort()
  }, [host, sid, listed])
  const row = listed ?? alone
  const log = useLog(host, client, sid)
  const st = row ? stateOf(row) : null
  const path = pathOf(row, byId)
  const tab = (t: Tab) => go({ ...route, tab: t, seq: null, call: null })

  return (
    <>
      <div className="flex h-10 flex-none items-center gap-3 border-b px-3">
        <span className="min-w-0 truncate">
          {path.map((p) => (
            <span key={p.id}>
              <button
                type="button"
                className="text-muted-foreground hover:text-strong underline-offset-2 hover:underline"
                onClick={() =>
                  go({ thread: p.id, tab: route.tab, seq: null, call: null })
                }
              >
                {p.title}
              </button>
              <span className="text-faint"> › </span>
            </span>
          ))}
          <b className="text-strong font-medium">{row?.title || sid}</b>
          <span className="text-faint"> {sid}</span>
        </span>
        {st && <span className={cn('flex-none', TONE[st])}>{st}</span>}
        <span className="flex-1" />
        <span className="flex flex-none gap-1" role="tablist">
          {TABS.map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={route.tab === t}
              className={cn(
                'rounded-sm px-2 py-0.5',
                route.tab === t
                  ? 'bg-panel-2 text-strong'
                  : 'text-muted-foreground hover:text-strong',
              )}
              onClick={() => tab(t)}
            >
              {t}
            </button>
          ))}
        </span>
      </div>
      {route.tab === 'transcript' && (
        <Transcript
          client={client}
          base={base}
          sid={sid}
          row={row}
          log={log}
          route={route}
          go={go}
        />
      )}
      {route.tab === 'setup' && (
        <Setup host={host} sid={sid} row={row} log={log} go={go} />
      )}
      {route.tab === 'computer' && (
        <Computer host={host} sid={sid} row={row} log={log} />
      )}
    </>
  )
}

const KIND: Record<Line['kind'], string> = {
  you: 'bg-panel-2 text-strong',
  call: 'text-status-running',
  out: 'text-muted-foreground',
  err: 'text-status-error',
  say: 'text-foreground',
  think: 'text-muted-foreground italic',
  dim: 'text-faint',
  gap: 'text-status-error',
}

// A body longer than this is drawn folded until asked for: its head only.
const FOLD_LINES = 40
const FOLD_CHARS = 4000
// A row's height before it is measured: a line, and its body as drawn.
const LINE_PX = 20

function folded(body: string): { head: string; lines: number } | null {
  if (body.length <= FOLD_CHARS) {
    let n = 0
    for (let i = body.indexOf('\n'); i >= 0; i = body.indexOf('\n', i + 1))
      if (++n > FOLD_LINES) break
    if (n <= FOLD_LINES) return null
  }
  let cut = 0
  for (let i = 0; i < FOLD_LINES && cut >= 0; i++)
    cut = body.indexOf('\n', cut + (i ? 1 : 0))
  const head = body.slice(0, Math.min(cut < 0 ? body.length : cut, FOLD_CHARS))
  let lines = 1
  for (let i = body.indexOf('\n'); i >= 0; i = body.indexOf('\n', i + 1))
    lines++
  return { head, lines }
}

function estimate(l: Line, open: boolean): number {
  if (!l.body) return LINE_PX + 2
  // Wrapped lines are not counted: the measure corrects it.
  const cap = open ? Infinity : FOLD_LINES + 1
  let n = 1
  for (
    let i = l.body.indexOf('\n');
    i >= 0 && n < cap;
    i = l.body.indexOf('\n', i + 1)
  )
    n++
  const folds = !open && (n >= cap || l.body.length > FOLD_CHARS)
  return LINE_PX * (1 + (folds ? FOLD_LINES + 1 : n)) + 2
}

const kb = (n: number) =>
  n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`

function Transcript({
  client,
  base,
  sid,
  row,
  log,
  route,
  go,
}: {
  client: Client
  base: string
  sid: string
  row: InspectSession | null
  log: Log
  route: InspectRoute
  go: (r: InspectRoute) => void
}) {
  const lines = useMemo(
    () => linesOf(log.events, log.gaps),
    [log.events, log.gaps],
  )
  const box = useRef<HTMLDivElement>(null)
  const sizer = useRef<HTMLDivElement>(null)
  // The reader is at the bottom: new lines keep it there. Scrolling up lets go.
  const atBottom = useRef(true)
  // Bodies opened in full, by line key: kept while their rows scroll out.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set())

  // Where a deep link points: its seq, or the first event of its call.
  const [target, setTarget] = useState<number | null>(route.seq)
  const { findCall } = log
  useEffect(() => {
    if (route.seq !== null || !route.call) return
    let on = true
    findCall(route.call).then(
      (s) => on && setTarget(s),
      () => {},
    )
    return () => {
      on = false
    }
  }, [route.call, route.seq, findCall])
  const shownTarget = route.seq ?? target

  // Rows: the head (earlier events, or the start), every line, the tail.
  const count = lines.length + 2
  const v = useVirtualizer({
    count,
    getScrollElement: () => box.current,
    estimateSize: (i) =>
      i === 0 || i === count - 1
        ? 28
        : estimate(lines[i - 1], opened.has(lines[i - 1].key)),
    getItemKey: (i) =>
      i === 0 ? 'head' : i === count - 1 ? 'tail' : lines[i - 1].key,
    overscan: 12,
    paddingStart: 8,
    paddingEnd: 8,
  })

  // Read back until the target is held.
  const first = log.events[0]?.seq ?? null
  const { earlier, loading, loadTo } = log
  useEffect(() => {
    if (shownTarget === null || first === null || loading) return
    if (first > shownTarget && earlier) void loadTo(shownTarget)
  }, [shownTarget, first, earlier, loading, loadTo])

  // The line at the top of the view and how far above it the view starts:
  // where to put the view back when older lines land above it.
  const anchor = useRef<{ key: string; offset: number } | null>(null)
  const keep = () => {
    const el = box.current
    if (!el) return
    const top = v
      .getVirtualItems()
      .find((it) => it.end > el.scrollTop && it.index > 0)
    anchor.current = top
      ? { key: String(top.key), offset: top.start - el.scrollTop }
      : null
  }

  const scrolledTo = useRef<number | null>(null)
  const prepended = useRef(log.prepended)
  useLayoutEffect(() => {
    // A deep link: its line, centred, once it is held.
    if (shownTarget !== null && scrolledTo.current !== shownTarget) {
      const at = lines.findIndex((l) => l.seq >= shownTarget)
      const held = first !== null && (first <= shownTarget || !earlier)
      if (at >= 0 && held) {
        atBottom.current = false
        scrolledTo.current = shownTarget
        // Centred, unless that would hide its head: a tall row starts the view.
        const size = v.measurementsCache[at + 1]?.size ?? 0
        const tall = size > (box.current?.clientHeight ?? 0) / 2
        v.scrollToIndex(at + 1, { align: tall ? 'start' : 'center' })
        prepended.current = log.prepended
        return
      }
    }
    // Older lines above: the same line stays where it was.
    if (prepended.current !== log.prepended) {
      prepended.current = log.prepended
      const a = anchor.current
      if (a && !atBottom.current) {
        const at = lines.findIndex((l) => l.key === a.key)
        const m = at >= 0 ? v.measurementsCache[at + 1] : undefined
        if (m) v.scrollToOffset(m.start - a.offset)
        return
      }
    }
    if (atBottom.current) v.scrollToIndex(count - 1, { align: 'end' })
  }, [lines, log.prepended, shownTarget, first, earlier, count, v])

  // Rows measured taller (streaming text, a body opened, wrapped lines) keep
  // the reader at the bottom when they were there.
  useEffect(() => {
    const el = box.current
    const s = sizer.current
    if (!el || !s) return
    const ro = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight
    })
    ro.observe(s)
    return () => ro.disconnect()
  }, [])

  const older = () => {
    if (!log.earlier || log.loading) return
    keep()
    void log.loadEarlier()
  }

  const running = !!row && (row.status === 'running' || !!row.activeTurnId)
  const head = (
    <div className="px-3 pb-1">
      {log.earlier ? (
        <button
          type="button"
          className="text-faint hover:text-strong"
          onClick={older}
        >
          {log.loading ? 'reading earlier events…' : '↑ earlier events'}
        </button>
      ) : (
        log.events.length > 0 && (
          <span className="text-faint">※ the start of the log</span>
        )
      )}
      {log.error && (
        <div className="text-status-error">
          could not read earlier events: {log.error}
        </div>
      )}
    </div>
  )
  const tail = (
    <>
      {log.streaming.map((b) => (
        <div
          key={b.blockId}
          className={cn(
            'px-3 pl-[calc(7ch+0.75rem)] whitespace-pre-wrap',
            b.type.startsWith('reasoning')
              ? 'text-muted-foreground italic'
              : 'text-foreground',
          )}
        >
          <span className="caret-end">
            {b.type.startsWith('reasoning') ? '✻ ' : '● '}
            {b.text}
          </span>
        </div>
      ))}
      <div className="text-faint px-3 pt-1 pl-[calc(7ch+0.75rem)]">
        {running ? (
          <span className="text-live">○ working… (interrupt below)</span>
        ) : row ? (
          `■ ${row.status}${row.archived ? ', archived' : ''}`
        ) : (
          ''
        )}
      </div>
    </>
  )

  return (
    <>
      <div
        ref={box}
        data-slot="inspect-transcript"
        className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
        onScroll={(e) => {
          const el = e.currentTarget
          atBottom.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 24
          keep()
          if (el.scrollTop < 40) older()
        }}
      >
        <div
          ref={sizer}
          className="relative w-full"
          style={{ height: v.getTotalSize() }}
        >
          {v.getVirtualItems().map((it) => {
            const l =
              it.index === 0 || it.index === count - 1
                ? null
                : lines[it.index - 1]
            return (
              <div
                key={it.key}
                data-index={it.index}
                ref={v.measureElement}
                className="absolute top-0 left-0 w-full"
                style={{ transform: `translateY(${it.start}px)` }}
              >
                {it.index === 0 ? (
                  head
                ) : !l ? (
                  tail
                ) : (
                  <TermLine
                    line={l}
                    on={
                      l.seq === shownTarget ||
                      (!!route.call && l.callId === route.call)
                    }
                    open={opened.has(l.key)}
                    toggle={() =>
                      setOpened((o) => {
                        const n = new Set(o)
                        if (!n.delete(l.key)) n.add(l.key)
                        return n
                      })
                    }
                    link={() =>
                      writeRoute(
                        base,
                        {
                          thread: sid,
                          tab: 'transcript',
                          seq: l.seq,
                          call: null,
                        },
                        location.search,
                      )
                    }
                    pick={() =>
                      go({
                        thread: sid,
                        tab: 'transcript',
                        seq: l.seq,
                        call: null,
                      })
                    }
                    pickCall={
                      l.callId
                        ? () =>
                            go({
                              thread: sid,
                              tab: 'transcript',
                              seq: null,
                              call: l.callId!,
                            })
                        : undefined
                    }
                  />
                )}
              </div>
            )
          })}
        </div>
      </div>
      <Prompt client={client} sid={sid} running={running} row={row} />
    </>
  )
}

// Text with the runner's `[secret:NAME]` marks drawn apart.
function Redacted({ text }: { text: string }) {
  return splitSecrets(text).map((p, i) =>
    p.secret ? (
      <mark
        key={i}
        className="text-status-pending rounded-sm bg-[color-mix(in_oklab,var(--status-pending)_15%,transparent)] px-0.5"
        title="redacted by the runner: a secret's value was here"
      >
        {p.text}
      </mark>
    ) : (
      p.text
    ),
  )
}

function Body({
  body,
  open,
  toggle,
}: {
  body: string
  open: boolean
  toggle: () => void
}) {
  // Counting a 64K body's lines is work: once per body.
  const fold = useMemo(() => folded(body), [body])
  const cls =
    'text-muted-foreground pl-[2ch] font-mono whitespace-pre-wrap not-italic'
  if (!fold) return <pre className={cls}>{<Redacted text={body} />}</pre>
  return (
    <>
      <pre className={cls}>
        {open ? <Redacted text={body} /> : <Redacted text={fold.head} />}
      </pre>
      <button
        type="button"
        className="text-faint hover:text-strong pl-[2ch] not-italic"
        onClick={toggle}
      >
        {open
          ? `▴ fold back to the first ${FOLD_LINES} lines`
          : `▾ all of it: ${fmt(fold.lines)} ${fold.lines === 1 ? 'line' : 'lines'}, ${kb(body.length)}`}
      </button>
    </>
  )
}

function TermLine({
  line: l,
  on,
  open,
  toggle,
  link,
  pick,
  pickCall,
}: {
  line: Line
  on: boolean
  open: boolean
  toggle: () => void
  link: () => string
  pick: () => void
  pickCall?: () => void
}) {
  return (
    <div
      data-seq={l.seq}
      className={cn(
        'group hover:bg-hover relative flex gap-[1ch] px-3',
        KIND[l.kind],
        on && 'bg-panel-2 shadow-[inset_2px_0_0_var(--live)]',
      )}
    >
      <button
        type="button"
        className="text-faint hover:text-strong w-[6ch] flex-none self-start text-right not-italic"
        title={`seq ${l.seq} · ${l.at}`}
        onClick={pick}
      >
        {l.seq}
      </button>
      <div className="min-w-0 flex-1">
        <div className="[overflow-wrap:anywhere] whitespace-pre-wrap">
          <Redacted text={l.text} />
          {(l.meta || l.secrets) && (
            <span className="text-faint not-italic">
              {'   '}
              {[l.meta, l.secrets && `redacted: ${l.secrets.join(', ')}`]
                .filter(Boolean)
                .join(' · ')}
            </span>
          )}
        </div>
        {l.body !== undefined && l.body !== '' && (
          <Body body={l.body} open={open} toggle={toggle} />
        )}
      </div>
      <span className="bg-background absolute top-0 right-3 hidden gap-3 px-1 not-italic group-hover:flex">
        {pickCall && (
          <button
            type="button"
            className="text-faint hover:text-strong"
            onClick={pickCall}
          >
            this call
          </button>
        )}
        <button
          type="button"
          className="text-faint hover:text-strong"
          onClick={() =>
            void navigator.clipboard?.writeText(location.origin + link())
          }
        >
          copy link
        </button>
      </span>
    </div>
  )
}

function Prompt({
  client,
  sid,
  running,
  row,
}: {
  client: Client
  sid: string
  running: boolean
  row: InspectSession | null
}) {
  const [text, setText] = useState('')
  const [said, setSaid] = useState<string | null>(null)
  const send = () => {
    const input = text.trim()
    if (!input) return
    setText('')
    setSaid(null)
    // Steer: read at the agent's next step while it runs, a new turn otherwise.
    client
      .send(sid, input, { ifBusy: 'steer' })
      .settled.catch((e: unknown) =>
        setSaid(`not sent: ${e instanceof Error ? e.message : String(e)}`),
      )
  }
  const interrupt = () => {
    setSaid(null)
    client
      .interrupt(sid)
      .settled.catch((e: unknown) =>
        setSaid(
          `not interrupted: ${e instanceof Error ? e.message : String(e)}`,
        ),
      )
  }
  return (
    <div className="flex-none border-t">
      {said && <div className="text-status-error px-3 pt-1">{said}</div>}
      <div className="flex items-start gap-[1ch] px-3 py-2">
        <b className="text-strong w-[6ch] flex-none text-right">&gt;</b>
        <textarea
          rows={Math.min(8, text.split('\n').length)}
          className="placeholder:text-faint min-w-0 flex-1 resize-none bg-transparent outline-none"
          aria-label="Steer the thread"
          placeholder={
            running
              ? 'steer it: read at its next step'
              : row?.archived
                ? 'archived; saying something wakes it'
                : 'say something to wake it'
          }
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault()
              send()
            }
          }}
        />
        {running && (
          <button
            type="button"
            className="text-status-error hover:bg-hover flex-none rounded-sm border px-2"
            onClick={interrupt}
          >
            interrupt
          </button>
        )}
      </div>
    </div>
  )
}

// A key and its value, on a 14ch column.
function Kv({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex gap-[1ch] px-3">
      <i className="text-faint w-[14ch] flex-none not-italic">{k}</i>
      <div className="min-w-0 flex-1 whitespace-pre-wrap">{children}</div>
    </div>
  )
}

// A read for a tab: its value, or what went wrong.
function useRead<T>(read: (signal: AbortSignal) => Promise<T>): {
  value: T | null
  error: string | null
} {
  const [v, setV] = useState<{ value: T | null; error: string | null }>({
    value: null,
    error: null,
  })
  useEffect(() => {
    const ac = new AbortController()
    read(ac.signal).then(
      (value) => setV({ value, error: null }),
      (e: unknown) => {
        if (!ac.signal.aborted)
          setV({
            value: null,
            error: e instanceof Error ? e.message : String(e),
          })
      },
    )
    return () => ac.abort()
  }, [read])
  return v
}

function Setup({
  host,
  sid,
  row,
  log,
  go,
}: {
  host: Host
  sid: string
  row: InspectSession | null
  log: Log
  go: (r: InspectRoute) => void
}) {
  const usage = useRead<InspectUsage>(
    useCallback((s) => usageOf(host, sid, s), [host, sid]),
  )
  const brief = useRead(
    useCallback(
      (s) =>
        eventsOf(host, sid, { types: 'message.received', limit: 1 }, s).then(
          (p) => p.events[0] ?? null,
        ),
      [host, sid],
    ),
  )
  const kids = useRead(
    useCallback(
      // Wrapped: a null inside is "not recorded", not "still reading".
      (s) => childrenOf(host, sid, s).then((threads) => ({ threads })),
      [host, sid],
    ),
  )
  const open = (id: string) =>
    go({ thread: id, tab: 'setup', seq: null, call: null })
  const first = brief.value
  const by = first?.actor
  const t = usage.value?.usage.total
  const tools = toolsUsed(log.events)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto py-2">
      <Kv k="id">{sid}</Kv>
      <Kv k="brief">
        {first
          ? show((first.data as { input?: unknown } | null)?.input)
          : brief.error
            ? `could not read: ${brief.error}`
            : '…'}
      </Kv>
      {row && (
        <>
          <Kv k="started">
            {row.createdAt} from {row.origin.type}
            {row.origin.client ? ` (${row.origin.client})` : ''}
            {by ? ` by ${by.name ?? by.id} via ${by.via}` : ''}
          </Kv>
          <Kv k="owner">
            {row.owner.name || row.owner.id}
            {row.owner.email ? ` <${row.owner.email}>` : ''}
          </Kv>
          {/* Absent where the server does not say: not the same as none. */}
          {row.parentSession !== undefined && (
            <Kv k="reports to">
              {row.parentSession ? (
                <Link onClick={() => open(row.parentSession!)}>
                  {row.parentSession}
                </Link>
              ) : (
                'the person'
              )}
            </Kv>
          )}
        </>
      )}
      {kids.value?.threads !== null && (
        <Kv k="its threads">
          {kids.value
            ? kids.value.threads.length
              ? kids.value.threads.map((k, i) => (
                  <span key={k.id}>
                    {i > 0 && ', '}
                    <Link onClick={() => open(k.id)}>{k.title || k.id}</Link>
                  </span>
                ))
              : 'none'
            : (kids.error ?? '…')}
        </Kv>
      )}
      {row && (
        <>
          <Kv k="model">{row.settings.model ?? 'the default'}</Kv>
          <Kv k="effort">{row.settings.effort ?? 'the default'}</Kv>
          <Kv k="mode">{row.settings.mode}</Kv>
          <Kv k="speed">{row.settings.speed ?? 'the default'}</Kv>
          <Kv k="context">
            {row.context.usedTokens === null
              ? 'not reported'
              : `${fmt(row.context.usedTokens)} of ${row.context.windowTokens === null ? '?' : fmt(row.context.windowTokens)} tokens`}
          </Kv>
          <Kv k="status">
            {row.status}
            {row.activeTurnId ? ` · turn ${row.activeTurnId}` : ''}
            {row.queued.length ? ` · ${row.queued.length} queued` : ''}
            {row.lastTurn
              ? ` · last turn ${row.lastTurn.status} ${row.lastTurn.endedAt}`
              : ''}
          </Kv>
          <Kv k="metadata">
            {Object.keys(row.metadata).length ? show(row.metadata) : 'none'}
          </Kv>
        </>
      )}
      <Kv k="tools used">
        {tools.length
          ? tools.map(([name, n]) => `${name} ×${n}`).join('  ')
          : 'none in the events held'}
      </Kv>
      <Kv k="spent">
        {t
          ? `${fmt(t.inputTokens)} in · ${fmt(t.outputTokens)} out · ${fmt(t.reasoningTokens)} thinking · ${fmt(t.cachedTokens)} cached · ${fmt(t.cacheWriteTokens)} cache write, over ${t.turns} turn${t.turns === 1 ? '' : 's'}`
          : usage.error
            ? `could not read: ${usage.error}`
            : '…'}
      </Kv>
      {usage.value && usage.value.usage.turns.length > 0 && (
        <div className="pt-2">
          <div className="text-faint grid grid-cols-[18ch_10ch_18ch_10ch_10ch_10ch] gap-[1ch] px-3">
            <span>turn</span>
            <span>status</span>
            <span>model</span>
            <span className="text-right">in</span>
            <span className="text-right">out</span>
            <span className="text-right">cached</span>
          </div>
          {usage.value.usage.more && (
            <div className="text-faint px-3">
              … older turns are counted above, not listed
            </div>
          )}
          {usage.value.usage.turns.map((u) => (
            <div
              key={u.turnId}
              className="grid grid-cols-[18ch_10ch_18ch_10ch_10ch_10ch] gap-[1ch] px-3"
            >
              <span className="truncate">{u.turnId}</span>
              <span className="text-muted-foreground">{u.status}</span>
              <span className="text-muted-foreground truncate">
                {u.model ?? '—'}
              </span>
              <span className="text-right">{fmt(u.inputTokens)}</span>
              <span className="text-right">{fmt(u.outputTokens)}</span>
              <span className="text-faint text-right">
                {fmt(u.cachedTokens)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function Link({
  onClick,
  children,
}: {
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className="text-live underline-offset-2 hover:underline"
      onClick={onClick}
    >
      {children}
    </button>
  )
}

function Computer({
  host,
  sid,
  row,
  log,
}: {
  host: Host
  sid: string
  row: InspectSession | null
  log: Log
}) {
  const c = useRead<InspectComputer>(
    useCallback((s) => computerOf(host, sid, s), [host, sid]),
  )
  const m = c.value?.computer.machine
  const th = c.value?.computer.thread
  const calls = openCalls(log.events)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto py-2">
      {c.error && (
        <Kv k="computer">
          <span className="text-status-error">could not read: {c.error}</span>
        </Kv>
      )}
      {c.value && (
        <>
          <Kv k="machine">
            {m
              ? `${m.state}${m.connected ? ', connected' : ''} · shared by the organization's threads`
              : 'none: the organization has no computer'}
          </Kv>
          {m && (
            <>
              <Kv k="size">
                {m.vcpus} vCPU · {m.memoryGiB} GB · {m.diskGiB} GB disk
              </Kv>
              <Kv k="since">{m.createdAt}</Kv>
              <Kv k="changed">{m.updatedAt}</Kv>
              {m.lastError && (
                <Kv k="last error">
                  <span className="text-status-error">{m.lastError}</span>
                </Kv>
              )}
            </>
          )}
          <Kv k="runner">
            {th
              ? `${th.runner}${th.activeTurnId ? ` · turn ${th.activeTurnId}` : ''}`
              : 'none on the machine for this thread'}
          </Kv>
          {th && (
            <>
              <Kv k="runs">
                {[th.model, th.effort, th.mode].filter(Boolean).join(' · ') ||
                  'the defaults'}
              </Kv>
              <Kv k="cwd">{th.workspace}</Kv>
            </>
          )}
        </>
      )}
      {!c.value && !c.error && <Kv k="computer">…</Kv>}
      <Kv k="running">
        {calls.length
          ? calls
              .map((e) => {
                const d = e.data as { toolName?: string; title?: string }
                return `${d.toolName ?? 'tool'}(${d.title ?? ''})  seq ${e.seq}`
              })
              .join('\n')
          : 'no tool call open in the events held'}
      </Kv>
      <Kv k="subagents">
        {row?.subagents.length
          ? row.subagents
              .map(
                (a) =>
                  `${a.name} · ${a.status}${a.activity ? ` · ${a.activity}` : ''}`,
              )
              .join('\n')
          : 'none running'}
      </Kv>
      <div className="text-faint px-3 pt-4">
        files and a shell are not here yet: the workspace and its terminal are
        read with an API key today, not the app's sign-in.
      </div>
    </div>
  )
}
