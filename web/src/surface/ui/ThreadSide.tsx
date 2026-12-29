import { useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft } from 'lucide-react'
import type { derive } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useChat, useHighlights, useS, useSurface, useUnder } from '../hooks'
import { useIsPhone } from '../phone/context'
import { paneMoves, paneRole, scrimMoves, usePaneFocus } from '../phone/pane'
import { editsFor } from '../store/doc-change'
import { SIDE_WIDTH } from '../store/surface-state'
import { askLine, failureLine, nameIn, pageOf, type ThreadView } from '../store/views'
import { foldMade, type SideOf } from './side-of'
import { DeviceLabel, DevicePanel } from './DevicePanel'
import { DocView } from './DocView'
import { I } from './icons'
import { TitleMk } from './Mark'
import { MergeButton } from './MergeButton'
import { DRAG } from './pane-classes'
import { pullRef, resultDetail, resultTitle } from './result-text'
import { usedLine, useBotUses } from './bot-uses'
import { AddSchedule, CheckIn, NoSchedule, ScheduleLine, SchedulePanel } from './Schedules'
import { ResultIcon } from './ResultIcon'
import { sideDrag } from './side-drag'
import { Tip } from './Tip'
import { Summary } from './Tray'

// A thread page's side column (design 026 4.3): what waits on the person here and under it, the
// threads under it with their state, its schedules, and what it made, with its thing's Doc. A device,
// a schedule or the Doc, opened, shows in its place. On a phone it slides in from the right over the conversation, as the
// list does from the left (phone/swipe.ts).

const HEAD = 'text-muted-foreground px-2 pt-3 pb-1 text-xs font-medium phone:text-meta'
const ROW =
  'hover:bg-row-hover focus-visible:bg-row-hover flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm outline-none phone:min-h-11 phone:active:bg-row-hover'

const MARK = 'w-2.5 justify-center'

export function ThreadSide({
  thread,
  side,
  sheet,
}: {
  thread: ThreadView
  side: SideOf
  sheet: boolean
}) {
  const surface = useSurface()
  const phone = useIsPhone()
  const hidden = useS((s) => s.sideHidden)
  const width = useS((s) => s.sideWidth)
  const shown = useS((s) => (s.device?.page === thread.id ? s.device.sid : null))
  const docOpen = useS((s) => s.doc === thread.id)
  const openId = useS((s) => (s.schedule?.page === thread.id ? s.schedule.id : null))
  const schedule = side.schedules.find((s) => s.id === openId)
  const all = useS((s) => s.rows.result)
  const deviceOf = useMemo(() => (shown ? [...all.values()].filter((r) => r.sessionId === shown) : null), [all, shown])
  const pane = useRef<HTMLDivElement>(null)
  usePaneFocus(pane, sheet)
  const openDevice = shown ? deviceOf?.filter((r) => r.type === 'device').pop() : undefined
  // A thread whose only side is its device shows the device, as before there were sections.
  const alone = !side.needs.length && !side.under && !side.doc && !side.schedules.length && side.made.every((m) => m.result.type === 'device')
  const device = openDevice ?? (alone ? side.device : null)
  const view: 'device' | 'doc' | 'schedule' | 'sections' = device ? 'device' : docOpen ? 'doc' : schedule ? 'schedule' : 'sections'
  const back = view !== 'sections' && !alone
  // On a phone it is a dialog, which an `aside` cannot be.
  const Pane = phone ? 'div' : 'aside'
  const close = () => (view === 'doc' ? surface.closeDoc() : view === 'schedule' ? surface.closeSchedule() : surface.closeDevice())

  return (
    <>
      {hidden && (
        <div className="bg-sidebar/50 flex w-11 flex-none flex-col items-center gap-1 border-l pt-2.5 phone:hidden">
          <Tip
            label={
              <>
                Show side column<Kbd>]</Kbd>
              </>
            }
            side="left"
          >
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Show side column"
              onClick={() => surface.toggleSide()}
            >
              {view === 'device' ? I.device : I.pane}
            </Button>
          </Tip>
        </div>
      )}
      {phone && (
        <Pressable type="button" aria-label="Close" data-scrim-of="side" inert={!sheet} className={cn(scrimMoves(sheet), 'z-10')} onClick={() => surface.closePane()} />
      )}
      <Pane
        ref={pane}
        {...paneRole(sheet)}
        data-pane-of="side"
        inert={phone && !sheet}
        style={{ width }}
        className={cn(
          'bg-background relative flex outline-none max-w-[min(60%,calc(100%-22rem))] min-w-0 flex-none flex-col border-l',
          'phone:bg-sidebar phone:absolute phone:inset-y-0 phone:right-0 phone:z-10 phone:border-l-0',
          // What it opens in its place needs the whole screen.
          view === 'sections' ? 'phone:w-[min(19.5rem,86%)]! phone:max-w-full' : 'phone:w-full! phone:max-w-full',
          phone ? paneMoves('side', sheet) : 'phone:hidden',
          hidden && 'wide:hidden',
        )}
        aria-label="Side column"
        data-side={view}
      >
        <div
          className="hover:bg-ring/40 active:bg-ring/60 absolute inset-y-0 -left-0.75 z-10 w-1.5 cursor-col-resize transition-colors phone:hidden"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the side column"
          title="Drag to resize; double-click to reset"
          onPointerDown={(e) => sideDrag(pane, (w) => surface.setSideWidth(w))(e)}
          onDoubleClick={() => surface.setSideWidth(SIDE_WIDTH)}
        />
        <div className={cn('flex h-12 flex-none items-center gap-0.5 pr-2 pl-2.5 select-none', DRAG)}>
          <Button
            variant="ghost"
            size={phone ? 'icon-touch' : 'icon-sm'}
            className={cn('phone:-ml-1.5', !back && 'hidden')}
            aria-label="Back"
            onClick={close}
          >
            <span className="contents phone:hidden">{I.back}</span>
            <ChevronLeft className="size-5 wide:hidden" />
          </Button>
          <span className={cn('flex min-w-0 flex-1 items-center gap-1.5 truncate px-1 font-medium', back && 'phone:pl-0')}>
            {view === 'device' ? <DeviceLabel /> : view === 'doc' ? 'Doc' : view === 'schedule' ? 'Schedule' : thread.bot ? 'In this bot' : thread.thing ? 'In this thing' : 'In this thread'}
          </span>
          <Tip
            label={
              <>
                Hide side column<Kbd>]</Kbd>
              </>
            }
          >
            <Button
              variant="ghost"
              size="icon-sm"
              className="phone:hidden"
              aria-label="Hide side column"
              onClick={() => surface.toggleSide()}
            >
              {I.pane}
            </Button>
          </Tip>
        </div>
        {view === 'device' && device ? (
          <DevicePanel device={device} results={deviceOf ?? thread.results} />
        ) : view === 'doc' ? (
          <div className="flex min-h-0 flex-1 flex-col px-4">
            <DocView thread={thread} />
          </div>
        ) : view === 'schedule' && schedule ? (
          <SchedulePanel key={schedule.id} s={schedule} />
        ) : (
          <Sections thread={thread} side={side} />
        )}
      </Pane>
    </>
  )
}

function Sections({ thread, side }: { thread: ThreadView; side: SideOf }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const under = useUnder(thread.id)
  const chat = useChat(thread.id)
  const me = useS((s) => s.me)
  // The tray under the chat is the conversation's; what the bot says of itself stands here (design 028 8.3).
  const about = chat !== thread.id ? thread.session.page?.summary : null
  const [doneOpen, setDoneOpen] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)
  const [allOpen, setAllOpen] = useState(false)
  const { kept, folded } = foldMade(side.made.filter((m) => m.visible))
  const hidden = side.made.filter((m) => !m.visible)
  const doc = side.doc && (
    <Pressable type="button" className={ROW} onClick={() => surface.openDoc()}>
      <span className="text-muted-foreground flex-none">{I.doc}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate">Doc</span>
        {editsFor(thread, me).length > 0 && <span className="text-muted-foreground block truncate text-xs">A change waits for your yes</span>}
      </span>
    </Pressable>
  )
  return (
    <div className="flex-1 overflow-y-auto pr-3 pb-4 pl-1.5">
      {/* A bot is what its Doc says: first (design 028 4.3). */}
      {about && (
        <div className="text-muted-foreground px-2.5 pt-1 pb-3" data-bot-summary>
          <Summary text={about} />
        </div>
      )}
      {thread.bot && doc}
      {side.needs.length > 0 && (
        <Section title="Needs you" count={side.needs.length}>
          {side.needs.map((r) => (
            <Need key={`${r.kind}:${r.id}`} r={r} here={thread.id} />
          ))}
        </Section>
      )}
      {side.under && (
        <Section title="Threads">
          {under.open.map((t) => (
            <Child key={t.id} t={t} />
          ))}
          {under.finished.map((t) => (
            <Child
              key={t.id}
              t={t}
              end={
                // A thread under this one says it is finished: confirmed here, which is its Done.
                <Button
                  size="xs"
                  variant={phone ? 'secondary' : 'outline'}
                  phone="act"
                  onClick={() => (t.finish ? surface.accept(t.finish.id) : surface.done(t.id, { stay: true }))}
                >
                  Done
                </Button>
              }
            />
          ))}
          {under.done.length > 0 && (
            <Pressable
              type="button"
              className={cn(ROW, 'text-muted-foreground text-xs')}
              aria-expanded={doneOpen}
              onClick={() => setDoneOpen(!doneOpen)}
            >
              <span className={cn('transition-transform [&_svg]:size-3', doneOpen && 'rotate-90')}>{I.chevR}</span>
              {under.done.length} done
            </Pressable>
          )}
          {doneOpen && under.done.map((t) => <Child key={t.id} t={t} />)}
        </Section>
      )}
      {side.schedules.length > 0 && (
        <Section title="Schedules">
          {side.schedules.map((s) => (
            <ScheduleLine key={s.id} s={s} className={ROW} />
          ))}
          <CheckIn at={thread.session.checkAt} />
        </Section>
      )}
      {(side.made.length > 0 || (doc && !thread.bot)) && (
        <Section title="Made">
          {!thread.bot && doc}
          {kept.map((m) => (
            <Made key={m.result.id} m={m} page={thread.id} />
          ))}
          {folded.length > 0 && (
            <Pressable
              type="button"
              className={cn(ROW, 'text-muted-foreground text-xs')}
              aria-expanded={filesOpen}
              onClick={() => setFilesOpen(!filesOpen)}
            >
              <span className={cn('transition-transform [&_svg]:size-3', filesOpen && 'rotate-90')}>{I.chevR}</span>
              {folded.length} files
            </Pressable>
          )}
          {filesOpen && folded.map((m) => <Made key={m.result.id} m={m} page={thread.id} />)}
          {hidden.length > 0 && (
            <Pressable
              type="button"
              className={cn(ROW, 'text-muted-foreground text-xs')}
              aria-expanded={allOpen}
              onClick={() => setAllOpen(!allOpen)}
            >
              <span className={cn('transition-transform [&_svg]:size-3', allOpen && 'rotate-90')}>{I.chevR}</span>
              Show all ({hidden.length} more)
            </Pressable>
          )}
          {allOpen && hidden.map((m) => <Made key={m.result.id} m={m} page={thread.id} />)}
        </Section>
      )}
      {thread.bot && <Used bot={thread.id} />}
      <Highlights sid={chat ?? thread.id} />
      {/* What the bot did when no one was talking to it is not in the conversation: here, quietly (design 028 8.3). */}
      {chat !== null && chat !== thread.id && (
        <Pressable
          type="button"
          data-own
          className={cn(ROW, 'text-muted-foreground mt-3 text-xs')}
          onClick={() => {
            surface.openOwn()
            if (phone) surface.closePane()
          }}
        >
          What it did on its own
        </Pressable>
      )}
      {!side.schedules.length && !thread.done && !thread.standIn && !thread.session.runOf && (
        <Section title="Schedules" add={<AddSchedule sid={thread.id} />}>
          <NoSchedule sid={thread.id} />
          <CheckIn at={thread.session.checkAt} />
        </Section>
      )}
    </div>
  )
}

// The connections and repositories the bot was seen to use, for its owner (design 031 3.4). None are listed while there are none.
function Used({ bot }: { bot: string }) {
  const own = useS((s) => s.rows.session.get(bot)?.owner.id === s.me)
  const { used, more, loading, showMore } = useBotUses(bot, own)
  if (!used.length) return null
  return (
    <Section title="Has used">
      {used.map((u) => (
        <div key={`${u.kind}:${u.id}`} data-side-use className="flex min-h-8 min-w-0 items-center gap-2 px-2 py-1 text-sm phone:min-h-11">
          <span className="text-muted-foreground flex-none">{u.kind === 'repository' ? I.repo : I.connection}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate" title={u.label}>{u.label}</span>
            <span className="text-muted-foreground block truncate text-xs">{usedLine(u)}</span>
          </span>
        </div>
      ))}
      {more && (
        <Pressable type="button" className={cn(ROW, 'text-muted-foreground text-xs')} disabled={loading} onClick={showMore}>
          Show more
        </Pressable>
      )}
    </Section>
  )
}

// The passages highlighted in this thread (work 194), each a way to its place.
function Highlights({ sid }: { sid: string }) {
  const surface = useSurface()
  const rows = useHighlights(sid)
  if (!rows.length) return null
  return (
    <Section title="Highlights">
      {rows.map((h) => (
        <span key={h.id} className="group/hl relative flex min-w-0 items-center">
          <Pressable
            type="button"
            data-side-highlight
            className={cn(ROW, 'flex-1 group-hover/hl:pr-8')}
            onClick={() => surface.openThread(sid, { at: h.atSeq, call: null, q: h.passage })}
          >
            <span className="grid size-3.5 flex-none place-items-center [&>span]:size-2">{I.swatch}</span>
            <span className="min-w-0 flex-1 truncate">{h.passage}</span>
          </Pressable>
          <Pressable
            type="button"
            aria-label="Remove highlight"
            title="Remove highlight"
            className="text-faint hover:text-foreground focus-visible:focus-ring absolute right-1.5 grid size-6 place-items-center rounded-md opacity-0 outline-none group-hover/hl:opacity-100 focus-visible:opacity-100"
            onClick={() => surface.highlight(sid, h.atSeq, h.passage, false)}
          >
            {I.x}
          </Pressable>
        </span>
      ))}
    </Section>
  )
}

function Section(props: { title: string; count?: number; add?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col">
      <h3 className={cn(HEAD, props.add && 'relative')}>
        {props.title}
        {props.count ? <span className="text-muted-foreground/60 ml-1.5 tabular-nums">{props.count}</span> : null}
        {props.add}
      </h3>
      {props.children}
    </section>
  )
}

function Child({ t, end }: { t: ThreadView; end?: ReactNode }) {
  const surface = useSurface()
  return (
    <span className="flex min-w-0 items-center gap-1">
      <Pressable type="button" className={cn(ROW, 'flex-1')} onClick={() => surface.openThread(t.id)} data-mark={t.mark ?? ''}>
        <TitleMk mark={t.mark} small className={cn(MARK, !(t.under || t.line) && 'self-center')} />
        <span className="min-w-0 flex-1">
          <span className={cn('block truncate', t.unread && 'font-semibold', t.done && 'text-muted-foreground')}>{t.title}</span>
          {(t.under || t.line) && (
            <span className="text-muted-foreground block truncate text-xs">{t.under || t.line}</span>
          )}
        </span>
      </Pressable>
      {end}
    </span>
  )
}

function Need({ r, here }: { r: derive.NeedsYouRow; here: string }) {
  const surface = useSurface()
  const s = useS((st) => st.rows.session.get(r.threadId))
  // One asked in the reader's conversation with a bot is asked on the bot's page, and goes by the bot's name anywhere.
  const where = useS((st) => pageOf(st.rows, st.me, r.threadId))
  const name = useS((st) => nameIn(st.rows, r.threadId))
  const ask = r.kind === 'ask' ? s?.asks.find((a) => a.id === r.id) : undefined
  const text =
    r.what ?? (ask ? askLine(ask) : r.kind === 'failure' ? (s && failureLine(s)) || 'It stopped with an error' : 'Needs you')
  return (
    <Pressable
      type="button"
      className={ROW}
      onClick={() => surface.openThread(r.threadId, { at: r.atSeq, call: r.atCall })}
    >
      <TitleMk
        mark={r.kind === 'failure' ? 'failed' : 'needs'}
        small
        className={cn(MARK, where === here && 'self-center')}
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{text}</span>
        {where !== here && (
          <span className="text-muted-foreground block truncate text-xs">{name}</span>
        )}
      </span>
    </Pressable>
  )
}

// One thing made: opens it, with Merge beside a pull request that can merge. One that is over
// (merged, closed) or hidden from this page is dimmed, so what is still open reads first.
function Made({ m: { result: r, from, visible }, page }: { m: SideOf['made'][number]; page: string }) {
  const surface = useSurface()
  // Which pull request it is, "opencomputer #1490", unless the title already says so.
  const detail = [from, r.title ? pullRef(r) : null, resultDetail(r)].filter(Boolean).join(' · ')
  const label = visible ? 'Hide from this page' : 'Show on this page'
  const over = !visible || (r.type === 'pr' && (r.state === 'merged' || r.state === 'closed'))
  return (
    <span className="group/row flex min-w-0 items-center gap-1">
      <Pressable type="button" className={cn(ROW, 'flex-1')} onClick={() => surface.openResult(r)}>
        <ResultIcon result={r} />
        <span className="min-w-0 flex-1">
          <span className={cn('block truncate', over && 'text-muted-foreground')}>{resultTitle(r)}</span>
          {detail && <span className="text-muted-foreground block truncate text-xs">{detail}</span>}
        </span>
      </Pressable>
      <Tip label={label}>
        <Button
          variant="ghost"
          size="icon-xs"
          // A phone has no hover to show it, and a button no one sees is one tapped by mistake.
          tone="faint"
        className={cn(visible && 'opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 phone:hidden')}
          aria-label={label}
          onClick={() => surface.setVisible(page, r.id, !visible)}
        >
          {visible ? I.hide : I.show}
        </Button>
      </Tip>
      <MergeButton result={r} phone="act" />
    </span>
  )
}
