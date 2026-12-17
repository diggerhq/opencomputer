import { useState, type ReactNode } from 'react'
import type { AreaRow, AskRow, ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useA, useAreas } from '../areas-hooks'
import { askButtons, decidedOf, opLine, sessionAskLine, type WorkView } from '../store/area-views'
import { ms, short } from '../store/times'
import { DevicePanel } from './DevicePanel'
import { deviceOf } from './device-meta'
import { ProvideFile } from './AskRow'
import { I } from './icons'
import { DRAG } from './pane-classes'
import { ResultIcon } from './ResultIcon'
import { resultTitle } from './result-text'

// The pane beside a conversation in focus (design 025 section 5.5): where the
// work stands (aim, stands at, next, when the person hears next or what it
// waits for), what it made, what it asks, what it decided, the area's
// instructions folded, and how many sessions it runs. The device is its second
// tab. Under 960 px it is a sheet over the conversation, opened from the header.

export const SIDE_W = 'w-[22rem]'

const LABEL = 'text-muted-foreground text-meta flex items-center gap-2 pb-1.5 font-medium'

function Section({ label, count, aside, children }: { label: string; count?: number; aside?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={label} className="border-b px-4 py-4 last:border-b-0">
      <h2 className={cn(LABEL, !label && 'sr-only')}>
        {label || 'Where it stands'}
        {count !== undefined && <span className="text-faint font-normal tabular-nums">{count}</span>}
        {aside && <span className="ml-auto font-normal">{aside}</span>}
      </h2>
      {children}
    </section>
  )
}

function Field({ label, children, tone }: { label: string; children: ReactNode; tone?: 'late' }) {
  return (
    <div className="grid grid-cols-[5.5rem_1fr] gap-x-3 py-1">
      <dt className="text-muted-foreground text-meta pt-px">{label}</dt>
      <dd className={cn('text-foreground min-w-0 text-pretty', tone === 'late' && 'text-status-pending')}>{children}</dd>
    </div>
  )
}

// The pane's frame: its tabs, a way back on a phone, and its body.
export function SidePane({
  tabs,
  tab,
  onTab,
  sheet,
  onSheet,
  children,
}: {
  tabs: { id: string; label: ReactNode }[]
  tab: string
  onTab: (id: string) => void
  sheet: boolean
  onSheet: (open: boolean) => void
  children: ReactNode
}) {
  return (
    <aside
      className={cn(
        'bg-background flex min-w-0 flex-none flex-col border-l',
        SIDE_W,
        'max-[959px]:animate-in max-[959px]:slide-in-from-right-4 max-[959px]:fade-in-0 max-[959px]:absolute max-[959px]:inset-y-0 max-[959px]:right-0 max-[959px]:z-10 max-[959px]:max-w-full max-[959px]:shadow-xl max-[959px]:duration-150',
        !sheet && 'max-[959px]:hidden',
      )}
      aria-label="Where it stands"
      data-side="focus"
    >
      <div className={cn('flex h-12 flex-none items-stretch gap-0.5 border-b pr-2 pl-2.5 select-none', DRAG)}>
        <div className="flex min-w-0 items-stretch" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === tab}
              className={cn(
                'relative flex items-center gap-1.5 px-2 whitespace-nowrap outline-none focus-visible:underline',
                t.id === tab
                  ? 'text-foreground after:bg-foreground font-medium after:absolute after:inset-x-2 after:-bottom-px after:h-0.5'
                  : 'text-muted-foreground hover:text-foreground',
              )}
              onClick={() => onTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground self-center min-[960px]:hidden" aria-label="Close" onClick={() => onSheet(false)}>
          {I.x}
        </Button>
      </div>
      {children}
    </aside>
  )
}

// An ask of the work, answered from the pane: its buttons, or a line to provide.
function PaneAsk({ ask }: { ask: AskRow }) {
  const areas = useAreas()
  const [text, setText] = useState('')
  const buttons = askButtons(ask)
  return (
    <div className="bg-card rounded-lg border px-3.5 py-3" data-ask={ask.id}>
      <div className="flex items-start gap-2">
        <span className="bg-status-pending mt-[0.4rem] inline-block size-[7px] flex-none rounded-full" aria-hidden />
        <div className="min-w-0">
          <p className="text-strong text-pretty font-medium">{ask.line}</p>
          {ask.why && <p className="text-muted-foreground text-meta mt-0.5 text-pretty">{ask.why}</p>}
        </div>
      </div>
      {ask.type === 'provide' && ask.accepts === 'file' ? (
        <div className="pl-[15px]">
          <ProvideFile ask={ask} selected={false} onSelect={() => {}} />
        </div>
      ) : ask.type === 'provide' ? (
        <form
          className="mt-2.5 flex gap-1.5 pl-[15px]"
          onSubmit={(e) => {
            e.preventDefault()
            if (text.trim()) areas.answer(ask.id, { text: text.trim() }, text.trim())
          }}
        >
          <input
            className="border-input bg-background focus-visible:ring-ring/50 h-8 min-w-0 flex-1 rounded-md border px-2.5 outline-none focus-visible:ring-2"
            placeholder="Type the answer"
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label={ask.line}
          />
          <Button size="sm" type="submit" disabled={!text.trim()}>
            Send
          </Button>
        </form>
      ) : (
        <div className="mt-2.5 flex flex-wrap gap-1.5 pl-[15px]">
          {buttons.map((b) => (
            <Button key={b.id} size="sm" variant={b.recommended ? 'default' : 'outline'} title={b.detail} onClick={() => areas.answer(ask.id, { choice: b.id }, b.label)}>
              {b.label}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}

function Made({ made }: { made: ResultRow[] }) {
  const areas = useAreas()
  const now = useA((s) => s.now)
  const [all, setAll] = useState(false)
  const shown = all ? made : made.slice(0, 4)
  return (
    <ul className="-mx-1.5 flex flex-col">
      {shown.map((r) => (
        <li key={r.id}>
          <button
            type="button"
            className="hover:bg-row-hover focus-visible:bg-row-hover flex min-h-9 w-full items-center gap-2.5 rounded-md px-1.5 text-left outline-none"
            onClick={() => (r.type === 'preview' && /^https?:/.test(r.ref) ? window.open(r.ref, '_blank', 'noopener') : areas.openResult(r.id))}
          >
            <ResultIcon result={r} />
            <span className="text-foreground min-w-0 flex-1 truncate">{resultTitle(r)}</span>
            <span className="text-meta text-faint flex-none tabular-nums">{r.state === 'running' ? 'live' : short(Math.max(ms(r.createdAt) ?? 0, r.stateAt ?? 0), now)}</span>
          </button>
        </li>
      ))}
      {made.length > 4 && (
        <li>
          <button type="button" className="text-muted-foreground hover:text-foreground text-meta px-1.5 pt-1" onClick={() => setAll(!all)}>
            {all ? 'Fewer' : `All ${made.length}`}
          </button>
        </li>
      )}
    </ul>
  )
}

export function Instructions({ area }: { area: AreaRow }) {
  const areas = useAreas()
  return (
    <details className="group/fold">
      <summary className="text-muted-foreground hover:text-foreground text-meta flex cursor-default list-none items-center gap-1.5 font-medium select-none [&::-webkit-details-marker]:hidden">
        <span className="inline-flex -rotate-90 transition-transform group-open/fold:rotate-0">{I.chev}</span>
        {area.name}’s instructions
        <span className="flex-1" />
        <button
          type="button"
          className="text-faint hover:text-foreground font-normal"
          onClick={(e) => {
            e.preventDefault()
            areas.go({ screen: 'settings', area: area.id })
          }}
        >
          Edit
        </button>
      </summary>
      {area.instructions.trim() ? (
        <ul className="text-foreground/90 mt-2 flex list-disc flex-col gap-1.5 pl-[1.6rem] marker:text-[var(--faint)]">
          {area.instructions
            .split('\n')
            .filter((l) => l.trim())
            .map((l, i) => (
              <li key={i} className="text-pretty">
                {l.replace(/^\s*[-*]\s*/, '')}
              </li>
            ))}
        </ul>
      ) : (
        <p className="text-muted-foreground mt-2 pl-[1.1rem]">None yet.</p>
      )}
    </details>
  )
}

function SessionsLink({ running, total, onOpen }: { running: number; total: number; onOpen: () => void }) {
  return (
    <button
      type="button"
      className="text-muted-foreground hover:text-foreground hover:bg-row-hover focus-visible:bg-row-hover flex h-10 w-full flex-none items-center gap-2 border-t px-4 text-left outline-none"
      onClick={onOpen}
      data-sessions
    >
      <span className="text-meta font-medium">Sessions</span>
      <span className="flex-1" />
      <span className="text-meta tabular-nums">
        {running > 0 && (
          <>
            <span className="mr-1.5 inline-block size-1.5 -translate-y-px rounded-full bg-[var(--live,#1264A3)]" aria-hidden />
            {running} running ·{' '}
          </>
        )}
        {total}
      </span>
      <span className="inline-flex -rotate-90" aria-hidden>
        {I.chev}
      </span>
    </button>
  )
}

// The work's pane.
export function Standing({ w, sheet, onSheet }: { w: WorkView; sheet: boolean; onSheet: (open: boolean) => void }) {
  const areas = useAreas()
  const now = useA((s) => s.now)
  const me = useA((s) => s.me)
  const rows = useA((s) => s.rows)
  const [tab, setTab] = useState('stands')
  const { work } = w
  const decided = decidedOf(rows, { me, now }).filter((op) => op.workId === work.id)
  const asks = w.needs
  const device = deviceOf(w.made)
  const finished = w.state === 'finished'
  const ended = w.state === 'ended'
  const hearNext = ms(work.hearNextAt)
  const waitAt = ms(work.waitAt) ?? ms(work.wait?.at)

  return (
    <SidePane
      tabs={[
        { id: 'stands', label: 'Where it stands' },
        { id: 'device', label: <>Device{device && <span className="bg-status-running inline-block size-1.5 rounded-full" aria-hidden />}</> },
      ]}
      tab={tab}
      onTab={setTab}
      sheet={sheet}
      onSheet={onSheet}
    >
      {tab === 'device' ? (
        device ? (
          <DevicePanel device={device} results={w.made} />
        ) : (
          <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center">
            <span className="text-faint [&_svg]:size-6">{I.device}</span>
            <p className="text-pretty">No device in this work. When it runs an app on an iPhone, Android or Mac, the screen shows here.</p>
          </div>
        )
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]">
            {finished && (
              <div className="border-b bg-status-running-bg/45 px-4 py-4" data-finished>
                <div className="flex items-start gap-2.5">
                  <span className="text-status-running mt-0.5 inline-flex flex-none [&_svg]:size-4">{I.check}</span>
                  <div className="min-w-0 flex-1">
                    <p className="text-strong font-medium">Finished{work.finishedAt ? ` · ${short(ms(work.finishedAt) ?? 0, now)}` : ''}</p>
                    {work.finishLine && <p className="text-foreground/90 mt-0.5 text-pretty">{work.finishLine}</p>}
                  </div>
                </div>
                <div className="mt-3 flex items-center gap-2 pl-[1.625rem]">
                  <Button size="sm" onClick={() => areas.done(work.id)}>
                    Done<Kbd className="ml-1 bg-white/15 text-current">E</Kbd>
                  </Button>
                  {w.lookAt && (
                    <Button size="sm" variant="outline" onClick={() => areas.openResult(w.lookAt!.id)}>
                      Look at it
                    </Button>
                  )}
                </div>
              </div>
            )}
            <Section label="">
              <dl className="-my-1">
                {work.aim && <Field label="Aim">{work.aim}</Field>}
                {work.stands && <Field label="Stands at">{work.stands}</Field>}
                {work.next && !finished && !ended && <Field label="Next">{work.next}</Field>}
                {!finished && !ended && work.wait && (
                  <Field label="Waiting">
                    {work.wait.line}
                    {waitAt !== null && <span className="text-muted-foreground"> · until {short(waitAt, now)}</span>}
                  </Field>
                )}
                {!finished && !ended && !work.wait && hearNext !== null && (
                  <Field label="Hear next" tone={w.late ? 'late' : undefined}>
                    <span className="tabular-nums">{w.late ? `late · said ${short(hearNext, now)}` : short(hearNext, now)}</span>
                  </Field>
                )}
                {!work.aim && !work.stands && <p className="text-muted-foreground py-1">It has not said where it stands yet.</p>}
              </dl>
            </Section>
            {asks.length > 0 && (
              <Section label="Needs you" count={asks.length}>
                <div className="flex flex-col gap-2">
                  {asks.map((n) =>
                    n.from === 'org' ? (
                      <PaneAsk key={n.ask.id} ask={n.ask} />
                    ) : (
                      <div key={n.ask.id} className="bg-card rounded-lg border px-3.5 py-3">
                        <p className="text-strong font-medium">{sessionAskLine(n.ask)}</p>
                        <p className="text-muted-foreground text-meta mt-0.5">Answer it in the conversation.</p>
                      </div>
                    ),
                  )}
                </div>
              </Section>
            )}
            {w.made.length > 0 && (
              <Section label="Made" count={w.made.length}>
                <Made made={w.made} />
              </Section>
            )}
            {decided.length > 0 && (
              <Section label="Decided" count={decided.length}>
                <ul className="flex flex-col gap-3">
                  {decided.map((op) => (
                    <li key={op.id} className="group/dec flex items-start gap-2" data-decided={op.id}>
                      <div className="min-w-0 flex-1">
                        <p className="text-foreground text-pretty">{opLine(op, rows)}</p>
                        <p className="text-muted-foreground text-meta mt-0.5 text-pretty">
                          {op.why && <>{op.why} · </>}
                          <span className="tabular-nums">{short(op.at, now)}</span>
                        </p>
                      </div>
                      <Button size="xs" variant="ghost" className="text-muted-foreground -mr-1.5 flex-none" onClick={() => areas.undo(op.id)}>
                        Reopen
                      </Button>
                    </li>
                  ))}
                </ul>
              </Section>
            )}
            {w.area && (
              <section className="px-4 py-4">
                <Instructions area={w.area} />
              </section>
            )}
          </div>
          <SessionsLink running={w.sessions.running} total={w.sessions.total} onOpen={() => areas.go({ screen: 'sessions', filter: { work: work.id } })} />
        </>
      )}
    </SidePane>
  )
}

// An area's pane in focus: what it is held to, its instructions, its open work.
export function AreaStanding({ area, sheet, onSheet }: { area: string; sheet: boolean; onSheet: (open: boolean) => void }) {
  const areas = useAreas()
  const v = useA((s) => s.areas[area])
  if (!v) return null
  const open = v.work.filter((w) => w.state !== 'ended')
  return (
    <SidePane tabs={[{ id: 'area', label: v.area.name }]} tab="area" onTab={() => {}} sheet={sheet} onSheet={onSheet}>
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]">
        {v.area.heldTo && (
          <Section label="Held to">
            <p className="text-foreground text-pretty">{v.area.heldTo}</p>
          </Section>
        )}
        {open.length > 0 && (
          <Section label="Work" count={open.length}>
            <ul className="-mx-1.5 flex flex-col">
              {open.map((w) => (
                <li key={w.work.id}>
                  <button
                    type="button"
                    className="hover:bg-row-hover focus-visible:bg-row-hover flex min-h-9 w-full items-center gap-2.5 rounded-md px-1.5 text-left outline-none"
                    onClick={() => areas.go({ screen: 'focus', work: w.work.id })}
                  >
                    <span className={cn('inline-block size-[7px] flex-none rounded-full', w.mark === 'yours' ? 'bg-status-pending' : w.mark === 'working' ? 'bg-[var(--live,#1264A3)]' : 'bg-[var(--faint)] opacity-50')} />
                    <span className="text-foreground min-w-0 flex-1 truncate">{w.work.title ?? 'Untitled work'}</span>
                    <span className="text-meta text-faint flex-none tabular-nums">{w.right ?? (w.state === 'finished' ? 'finished' : '')}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Section>
        )}
        <section className="px-4 py-4">
          <Instructions area={v.area} />
        </section>
      </div>
      <SessionsLink running={v.foot.sessions.running} total={v.foot.sessions.total} onOpen={() => areas.go({ screen: 'sessions', filter: { area } })} />
    </SidePane>
  )
}
