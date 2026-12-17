import { useEffect, useMemo, useRef, useState } from 'react'
import type { AskRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useA, useAreas, useMedia } from '../areas-hooks'
import { askOutcome, needKey, opLine, orderNeeds, workTitle, type NeedItem } from '../store/area-views'
import type { Location } from '../store/location'
import { ms, short } from '../store/times'
import { AskCard, AskFolded } from './AskRow'
import { Box } from './Box'
import { HarnessAsk } from './HarnessAsk'
import { I } from './icons'
import { COMPOSER, HD, MEASURE } from './pane-classes'
import { Group, Notice, Skeleton } from './Stand'
import { GROUP, WorkRow } from './WorkRow'

// "Needs you" (design 025 section 5.4): every open ask across the person's
// areas in one list, harness asks first, then oldest first, asks of one work
// together; then finished work to confirm, what was decided, and what was
// answered earlier this week. The first ask is selected on arrival and the
// cursor is not in the box, so `1` to `4` answer at once. An ask answered
// here folds in place to what was decided, until the screen is left.

// A plan opens beside the list where there is room for both.
const BESIDE = '(min-width: 1100px)'

export function Needs({ loc }: { loc: Extract<Location, { screen: 'needs' }> }) {
  const areas = useAreas()
  const v = useA((s) => s.needs)
  const rows = useA((s) => s.rows)
  const me = useA((s) => s.me)
  const now = useA((s) => s.now)
  const loaded = useA((s) => s.loaded)
  const sel = useA((s) => s.sel)
  const wide = useMedia('(min-width: 700px)')
  const roomy = useMedia(BESIDE)
  const scroller = useRef<HTMLDivElement>(null)
  // Asks closed after this moment stay on the screen, folded.
  const [since] = useState(() => now - 1000)
  const [chosen, setPlan] = useState<string | null>(null)

  // The open asks, and the ones answered here, in one order.
  const list = useMemo(() => {
    const closed: NeedItem[] = []
    for (const a of rows.ask.values())
      if (a.forMember === me && a.state !== 'open' && (ms(a.closedAt) ?? 0) >= since) closed.push({ from: 'org', ask: a })
    for (const s of rows.session.values())
      for (const a of s.asks) if (a.status !== 'open' && (ms(a.closedAt) ?? 0) >= since) closed.push({ from: 'session', session: s, ask: a })
    return orderNeeds([...v.needs, ...closed], rows)
  }, [v.needs, rows, me, since])
  const folded = useMemo(() => new Set(list.filter((n) => !v.needs.includes(n)).map(needKey)), [list, v.needs])
  const earlier = v.earlier.filter((a) => !folded.has(a.id))

  // On arrival: the ask the address names, or the first ask, is selected; the box is not focused.
  const arrived = useRef(false)
  useEffect(() => {
    if (arrived.current || !loaded) return
    arrived.current = true
    // Selected again even when the address already held it, so the box points at it.
    const named = loc.ask && v.needs.find((n) => needKey(n) === loc.ask)
    const held = sel?.kind === 'ask' && v.needs.find((n) => needKey(n) === sel.id)
    const first = named || held || v.needs[0]
    if (first) areas.select({ kind: 'ask', id: needKey(first) })
  }, [loaded, loc.ask, v.needs, sel, areas])

  // The selection moved by a key stays in sight.
  useEffect(() => {
    if (!sel) return
    scroller.current?.querySelector('[data-sel]')?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  // The plan open beside the list closes when it is answered.
  const planItem = chosen ? v.needs.find((n) => needKey(n) === chosen) : undefined
  const plan = planItem ? chosen : null
  const beside = roomy ? { open: plan, set: setPlan } : undefined

  const header = (
    <header className={cn(HD, 'gap-3')}>
      {!wide && (
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground -ml-2" aria-label="Areas" onClick={() => areas.go({ screen: 'home' })}>
          {I.back}
        </Button>
      )}
      <h1 className="text-strong flex-none font-semibold">Needs you</h1>
      {v.count > 0 && <span className="text-faint tabular-nums">{v.count}</span>}
      <span className="flex-1" />
      {v.count > 0 && (
        <span className="text-faint text-meta flex items-center gap-3 max-[700px]:hidden">
          <span className="flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd> move
          </span>
          <span className="flex items-center gap-1">
            <Kbd>1</Kbd>–<Kbd>4</Kbd> answer
          </span>
          <span className="flex items-center gap-1">
            <Kbd>O</Kbd> its work
          </span>
        </span>
      )}
    </header>
  )

  if (!loaded)
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col">
        {header}
        <div className={cn('min-h-0 flex-1 overflow-y-auto pt-6', MEASURE)}>
          <Notice />
          <Skeleton />
        </div>
      </div>
    )

  const empty = !list.length && !v.finished.length
  const after = (
    <>
      {v.decided.length > 0 && (
        <Group label="Decided" count={v.decided.length}>
          <ul className={GROUP}>
            {v.decided.map((op) => {
              const work = op.workId ? rows.work.get(op.workId) : undefined
              const area = rows.area.get(op.areaId ?? work?.areaId ?? '')
              return (
                <li key={op.id} className="flex min-h-10 items-center gap-2.5 py-1.5 pr-3 pl-4">
                  <span className="text-foreground min-w-0 max-w-[45%] shrink-0 truncate max-[700px]:max-w-none max-[700px]:flex-1">{opLine(op, rows)}</span>
                  {op.why && <span className="text-muted-foreground min-w-0 flex-1 truncate max-[700px]:hidden">{op.why}</span>}
                  <span className="text-faint text-meta ml-auto max-w-[30%] min-w-0 shrink truncate pl-2 max-[700px]:hidden">
                    {[area?.name, work ? workTitle(work) : null].filter(Boolean).join(' · ')}
                  </span>
                  <span className="text-faint text-meta w-12 flex-none text-right tabular-nums">{short(op.at, now)}</span>
                  <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => areas.undo(op.id)}>
                    Reopen
                  </Button>
                </li>
              )
            })}
          </ul>
        </Group>
      )}
      {earlier.length > 0 && (
        <Group label="Earlier" aside={<span className="text-faint">this week</span>}>
          <ul className={GROUP}>
            {earlier.map((a) => (
              <EarlierRow key={a.id} ask={a} />
            ))}
          </ul>
        </Group>
      )}
    </>
  )

  if (empty)
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col" data-slot="areas-needs">
        {header}
        <div ref={scroller} className={cn('min-h-0 flex-1 overflow-y-auto pb-6', MEASURE)}>
          <Notice />
          <div className={cn('flex flex-col items-center text-center', v.decided.length || earlier.length ? 'pt-[10vh] pb-10' : 'pt-[22vh]')}>
            <span className="text-muted-foreground mb-3 flex size-9 items-center justify-center rounded-full border [&_svg]:size-4">{I.check}</span>
            <h2 className="text-strong text-lg font-semibold tracking-tight">Nothing needs you</h2>
            <p className="text-muted-foreground mt-1 max-w-sm">When work in any area needs a decision, a file or your OK, it waits here.</p>
          </div>
          {after}
        </div>
        <div className={COMPOSER}>
          <Box />
        </div>
      </div>
    )

  const asks = list.length > 0 && (
    <Group label="Asks" count={v.count || undefined}>
      <ul className="flex flex-col gap-2">
        {list.map((n, i) =>
          folded.has(needKey(n)) ? (
            <AskFolded key={needKey(n)} item={n} showArea />
          ) : (
            <AskCard
              key={needKey(n)}
              item={n}
              showArea
              beside={beside}
              selected={sel?.kind === 'ask' && sel.id === needKey(n)}
              tab={!sel && i === 0}
            />
          ),
        )}
      </ul>
      {v.count === 0 && <p className="text-muted-foreground mt-3 px-1">That was everything. Nothing else needs you.</p>}
    </Group>
  )

  return (
    <div className="flex h-full min-w-0 flex-1" data-slot="areas-needs">
      <div className="flex h-full min-w-0 flex-1 flex-col">
        {header}
        <div ref={scroller} className={cn('min-h-0 flex-1 overflow-y-auto pt-5 pb-6', MEASURE)}>
          <Notice />
          {asks}
          {v.finished.length > 0 && (
            <Group
              label="Finished"
              count={v.finished.length}
              aside={
                v.finished.length > 1 && (
                  <Button size="xs" variant="ghost" className="text-muted-foreground -my-1" onClick={() => areas.doneAll(v.finished.map((w) => w.work.id))}>
                    Done, all
                  </Button>
                )
              }
            >
              <ul className={GROUP}>
                {v.finished.map((w) => (
                  <WorkRow key={w.work.id} w={w} showArea selected={sel?.kind === 'work' && sel.id === w.work.id} tab={!sel && !list.length} />
                ))}
              </ul>
            </Group>
          )}
          {after}
        </div>
        <div className={COMPOSER}>
          <Box />
        </div>
      </div>
      {beside && planItem?.from === 'session' && <PlanBeside item={planItem} onClose={() => setPlan(null)} />}
    </div>
  )
}

// The plan of a selected plan ask, beside the list, with its buttons.
function PlanBeside({ item, onClose }: { item: Extract<NeedItem, { from: 'session' }>; onClose: () => void }) {
  const work = useA((s) => (item.session.workId ? s.rows.work.get(item.session.workId) : undefined))
  const area = useA((s) => (work ? s.rows.area.get(work.areaId) : undefined))
  return (
    <aside aria-label="The plan" className="bg-background flex h-full w-[min(520px,40vw)] flex-none flex-col border-l" data-slot="needs-plan">
      <header className={cn(HD, 'gap-2')}>
        <span className="text-strong min-w-0 truncate font-semibold">The plan</span>
        <span className="text-faint text-meta min-w-0 truncate">{[area?.name, work ? workTitle(work) : item.session.title].filter(Boolean).join(' · ')}</span>
        <span className="flex-1" />
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground -mr-2" aria-label="Close the plan" onClick={onClose}>
          {I.x}
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 [&>div]:max-w-none">
        <HarnessAsk ask={item.ask} />
      </div>
    </aside>
  )
}

// An ask closed this week, on one line: what came of it, its line, where, when.
function EarlierRow({ ask }: { ask: AskRow }) {
  const now = useA((s) => s.now)
  const work = useA((s) => (ask.workId ? s.rows.work.get(ask.workId) : undefined))
  const area = useA((s) => s.rows.area.get(ask.areaId ?? work?.areaId ?? ''))
  const at = ms(ask.closedAt)
  const outcome =
    ask.state === 'withdrawn' ? 'Withdrawn' : ask.state === 'void' ? `Could not be done${ask.voidReason ? `: ${ask.voidReason}` : ''}` : askOutcome(ask)
  return (
    <li className="flex min-h-10 items-center gap-2.5 py-1.5 pr-3 pl-4" data-ask={ask.id}>
      <span className={cn('flex size-3.5 flex-none justify-center', ask.state === 'answered' ? 'text-muted-foreground' : 'text-faint')}>
        {ask.state === 'answered' ? I.check : I.x}
      </span>
      <span className="text-foreground min-w-0 flex-none truncate max-[700px]:flex-1 sm:max-w-[45%]">{ask.line}</span>
      <span className={cn('min-w-0 flex-1 truncate max-[700px]:hidden', ask.state === 'answered' ? 'text-muted-foreground' : 'text-faint')}>{outcome}</span>
      <span className="text-faint text-meta max-w-[25%] flex-none truncate max-[700px]:hidden">{area?.name}</span>
      {at !== null && <span className="text-faint text-meta w-12 flex-none text-right tabular-nums">{short(at, now)}</span>}
    </li>
  )
}
