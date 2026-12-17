import { lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import { memoryStorage } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useA, useAreas } from '../areas-hooks'
import { SurfaceContext, useS } from '../hooks'
import { STATE_LABEL, workTitle, type WorkView } from '../store/area-views'
import type { Areas } from '../store/areas-store'
import type { Location } from '../store/location'
import { createSurface, type Surface } from '../store/surface-store'
import { long } from '../store/times'
import { HelperRows } from './HelperRows'
import { I } from './icons'
import { MenuButton, type MenuItem } from './MenuButton'
import { HD, IN, MEASURE } from './pane-classes'
import { Rich } from './Rich'
import { SessionView } from './SessionView'
import { AreaStanding, Standing } from './Standing'
import { Tip } from './Tip'
import { workMenu } from './work-menu'
import { WorkMark } from './WorkMark'

const Review = lazy(() => import('./Review'))

// Focus (design 025 section 5.5): one conversation, a work's or an area's
// own, with where it stands beside it. The conversation is today's session
// view (SessionView.tsx, 8.12.2), read through the host the source gives for
// sessions: a store of today's view nested here, holding only what a
// conversation needs. The helpers of the work are pinned above its box; how
// the work began heads the conversation.

type FocusLoc = Extract<Location, { screen: 'focus' }>

// The nested store of today's view, made in an effect and closed in its
// cleanup, as Surface.tsx makes its own.
function useSessions(areas: Areas): Surface | null {
  const [surface, setSurface] = useState<Surface | null>(null)
  useEffect(() => {
    const c = areas.source.conversations?.()
    if (!c) return
    const made = createSurface({ host: c.host, storage: memoryStorage() })
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSurface(made)
    return () => {
      made.close()
      c.close()
    }
  }, [areas])
  return surface
}

// A result opened in the conversation is the location's (`?r=`), so Esc and
// the address close it; the nested store shows it.
function useResultBridge(areas: Areas, surface: Surface | null) {
  useEffect(() => {
    if (!surface) return
    const sync = () => {
      const want = areas.get().loc.result ?? null
      const s = surface.store.getState()
      if (want === (s.loc.result ?? null)) return
      if (!want) return surface.closeResult()
      const row = s.rows.result.get(want)
      if (row) surface.openResult(row)
    }
    const stopInner = surface.store.subscribe((s, p) => {
      if (s.loc.result !== p.loc.result) areas.openResult(s.loc.result ?? null)
      else if (s.rows.result !== p.rows.result) sync()
    })
    const stopOuter = areas.store.subscribe((s, p) => {
      if (s.loc.result !== p.loc.result) sync()
    })
    sync()
    return () => {
      stopInner()
      stopOuter()
    }
  }, [areas, surface])
}

function ReviewLayer() {
  const result = useS((s) => s.loc.result)
  if (!result) return null
  return (
    <Suspense fallback={null}>
      <Review key={result} resultId={result} />
    </Suspense>
  )
}

export function Focus({ loc }: { loc: FocusLoc }) {
  const areas = useAreas()
  const surface = useSessions(areas)
  useResultBridge(areas, surface)
  const body = 'work' in loc ? <WorkFocus id={loc.work} /> : <AreaFocus area={loc.area} />
  if (!surface) return <div className="flex h-full min-w-0 flex-1 flex-col">{body}</div>
  return (
    <SurfaceContext.Provider value={surface}>
      <div className="flex h-full min-w-0 flex-1 flex-col" data-focus={'work' in loc ? loc.work : loc.area}>
        {body}
      </div>
      <ReviewLayer />
    </SurfaceContext.Provider>
  )
}

// ---- the header ----

function Back({ label }: { label: string }) {
  const areas = useAreas()
  return (
    <Tip
      label={
        <>
          Back to {label}
          <Kbd>Esc</Kbd>
        </>
      }
    >
      <Button variant="ghost" size="sm" className="text-muted-foreground -ml-2 gap-1.5 px-2 font-normal" onClick={() => areas.leave()}>
        {I.back}
        <span className="max-w-[10rem] truncate max-[700px]:hidden">{label}</span>
      </Button>
    </Tip>
  )
}

function Title({ w }: { w: WorkView }) {
  const areas = useAreas()
  const [editing, setEditing] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (editing) input.current?.select()
  }, [editing])
  const title = workTitle(w.work)
  if (editing)
    return (
      <input
        ref={input}
        defaultValue={title}
        aria-label="Rename the work"
        className="text-strong border-input bg-background focus-visible:ring-ring/40 -ml-1 h-8 min-w-0 flex-1 rounded-md border px-1.5 font-semibold outline-none focus-visible:ring-2 sm:max-w-[28rem]"
        onBlur={(e) => {
          areas.rename(w.work.id, e.currentTarget.value)
          setEditing(false)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            e.currentTarget.value = title
            e.currentTarget.blur()
          }
        }}
      />
    )
  return (
    <h1 className="text-strong min-w-0 cursor-text truncate font-semibold" title="Double-click to rename" onDoubleClick={() => setEditing(true)}>
      {title}
    </h1>
  )
}

function SideToggle({ open, onOpen }: { open: boolean; onOpen: (open: boolean) => void }) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className={cn('text-muted-foreground min-[960px]:hidden', open && 'bg-row-selected')}
      aria-label="Where it stands"
      aria-pressed={open}
      onClick={() => onOpen(!open)}
    >
      {I.pane}
    </Button>
  )
}

function WorkHeader({ w, sheet, onSheet }: { w: WorkView; sheet: boolean; onSheet: (open: boolean) => void }) {
  const areas = useAreas()
  const finished = w.state === 'finished'
  const items = (): MenuItem[] => workMenu(areas, w).filter((i) => i === 'sep' || i.label !== 'Focus')
  return (
    <header className={cn(HD, 'gap-2.5')}>
      <Back label={w.area?.name ?? 'Back'} />
      <span className="text-faint -ml-1 max-[700px]:hidden" aria-hidden>
        /
      </span>
      <WorkMark mark={w.mark} />
      <Title w={w} />
      <span
        className={cn(
          'text-meta flex-none rounded-full border px-2 leading-5 max-[520px]:hidden',
          w.state === 'yours' || w.late ? 'text-status-pending border-status-pending/30' : 'text-muted-foreground',
        )}
        data-state={w.state}
      >
        {w.late ? 'late' : STATE_LABEL[w.state]}
      </span>
      {w.work.keep && <span className="text-faint text-xs">kept</span>}
      <span className="flex-1" />
      {finished && (
        <Button size="sm" className="flex-none" onClick={() => areas.done(w.work.id)}>
          Done<Kbd className="ml-1 bg-white/15 text-current">E</Kbd>
        </Button>
      )}
      <SideToggle open={sheet} onOpen={onSheet} />
      <MenuButton label={`${workTitle(w.work)}: more`} items={items} />
    </header>
  )
}

// ---- the head of the conversation: how the work began ----

interface StartArgs {
  said?: string
  saidBy?: string
  reply?: string
  reason?: string
  brief?: string
}

function Brief({ text }: { text: string }) {
  return (
    <details className="group/brief max-w-180">
      <summary className="text-muted-foreground hover:text-foreground text-meta inline-flex cursor-default list-none items-center gap-1.5 font-medium select-none [&::-webkit-details-marker]:hidden">
        <span className="inline-flex -rotate-90 transition-transform group-open/brief:rotate-0">{I.chev}</span>
        Brief
      </summary>
      <div className="bg-card mt-2 rounded-lg border px-4 py-3">
        <Rich text={text} />
      </div>
    </details>
  )
}

function StartHead({ work }: { work: string }) {
  const op = useA((s) => {
    for (const o of s.rows.op.values()) if (String(o.name) === 'work.start' && o.workId === work && !o.undoneBy) return o
    return null
  })
  const area = useA((s) => (op?.areaId ? s.rows.area.get(op.areaId) : undefined))
  const now = useA((s) => s.now)
  const me = useA((s) => s.me)
  const myName = useA((s) => s.name)
  if (!op) return null
  const a = (op.args ?? {}) as StartArgs
  const name = area?.name ?? 'its area'
  return (
    <div className="flex flex-col gap-3" data-start-head>
      {a.said ? (
        <>
          <div className="bg-foreground/7 dark:bg-muted/60 max-w-180 rounded-lg px-3.5 py-2.5">
            <div className="text-muted-foreground text-meta">
              {a.saidBy && a.saidBy !== me ? a.saidBy : myName} · said to {name} · {long(op.at, now)}
            </div>
            <Rich text={a.said} size="reading" />
          </div>
          {a.reply && (
            <div className="max-w-180">
              <div className="text-muted-foreground text-meta mb-0.5 font-medium">{name}</div>
              <Rich text={a.reply} size="reading" />
            </div>
          )}
        </>
      ) : (
        <p className="text-muted-foreground max-w-180 text-pretty">
          <span className="text-foreground font-medium">Started by {name}:</span> {a.reason ?? 'no reason given'}
          <span className="text-faint"> · {long(op.at, now)}</span>
        </p>
      )}
      {a.brief && <Brief text={a.brief} />}
      <div className="text-faint text-meta flex items-center gap-3 pt-1" aria-hidden>
        <span className="h-px flex-1 bg-[var(--border)]" />
        the work’s session
        <span className="h-px flex-1 bg-[var(--border)]" />
      </div>
    </div>
  )
}

// ---- a piece of work in focus ----

// A conversation's shape, pulsing, while the areas load.
function Loading() {
  return (
    <div className="flex flex-col gap-6" aria-busy="true" aria-label="Loading">
      <div className="bg-foreground/7 h-14 w-[62%] animate-pulse rounded-lg" />
      {[[70, 54, 38], [64, 46]].map((ws, i) => (
        <div key={i} className="flex flex-col gap-2.5">
          {ws.map((w) => (
            <span key={w} className="bg-foreground/10 h-2.5 animate-pulse rounded-full" style={{ width: `${w}%` }} />
          ))}
        </div>
      ))}
    </div>
  )
}

function Missing({ title, words }: { title: string; words: string }) {
  const loaded = useA((s) => s.loaded)
  return (
    <div className={cn(IN, 'flex-1')}>
      <header className={HD}>
        <Back label="Back" />
        <h1 className="text-strong truncate font-semibold">{loaded ? title : ''}</h1>
      </header>
      <div className={cn('pt-10', MEASURE)}>{loaded ? <p className="text-muted-foreground">{words}</p> : <Loading />}</div>
    </div>
  )
}

function WorkFocus({ id }: { id: string }) {
  const areas = useAreas()
  const w = useA((s) => s.works.get(id))
  const surface = useNestedOrNull()
  const [sheet, setSheet] = useState(false)
  const finished = w?.state === 'finished'

  // `e`: Done, while the work in focus is finished (5.7).
  useEffect(() => {
    if (!finished) return
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (e.key !== 'e' || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      if (areas.get().sel) return
      e.preventDefault()
      areas.done(id)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [areas, id, finished])

  if (!w) return <Missing title="Work" words="This work is not here any more." />
  const header = <WorkHeader w={w} sheet={sheet} onSheet={setSheet} />
  const side = <Standing w={w} sheet={sheet} onSheet={setSheet} />
  if (!surface)
    return (
      <div className="flex h-full min-w-0">
        <div className={cn(IN, 'flex-1')}>
          {header}
          <div className={cn('pt-10', MEASURE)}>
            <p className="text-muted-foreground">The conversation is not shown here yet.</p>
          </div>
        </div>
        {side}
      </div>
    )
  return (
    <SessionView
      key={w.work.sessionId}
      sid={w.work.sessionId}
      header={header}
      side={side}
      lines={{ of: 'work', session: w.work.sessionId, work: id }}
      head={<StartHead work={id} />}
      dock={<HelperRows work={id} />}
    />
  )
}

// ---- an area's own conversation in focus ----

function AreaFocus({ area }: { area: string }) {
  const v = useA((s) => s.areas[area])
  const surface = useNestedOrNull()
  const [sheet, setSheet] = useState(false)
  if (!v) return <Missing title="Area" words="This area is not here any more." />
  const sid = v.area.sessionId
  const header = (
    <header className={cn(HD, 'gap-2.5')}>
      <Back label={v.area.name} />
      <span className="text-faint -ml-1 max-[700px]:hidden" aria-hidden>
        /
      </span>
      <h1 className="text-strong min-w-0 truncate font-semibold">{v.area.name}’s conversation</h1>
      {v.live && <WorkMark mark="working" small />}
      <span className="flex-1" />
      <SideToggle open={sheet} onOpen={setSheet} />
    </header>
  )
  const side = <AreaStanding area={area} sheet={sheet} onSheet={setSheet} />
  if (!sid || !surface)
    return (
      <div className="flex h-full min-w-0">
        <div className={cn(IN, 'flex-1')}>
          {header}
          <div className={cn('pt-10', MEASURE)}>
            <p className="text-muted-foreground">{sid ? 'The conversation is not shown here yet.' : `Nothing has been said to ${v.area.name} yet.`}</p>
          </div>
        </div>
        {side}
      </div>
    )
  return <SessionView key={sid} sid={sid} header={header} side={side} lines={{ of: 'area', session: sid, area }} />
}

// The nested store, when the source gives one.
const useNestedOrNull = (): Surface | null => useContext(SurfaceContext)
