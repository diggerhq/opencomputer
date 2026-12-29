import { useMemo, useState, type ReactNode } from 'react'
import type { derive } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { cn } from '@/lib/utils'
import { useChat, useHighlights, useS, useSurface, useUnder } from '../hooks'
import { useIsPhone } from '../phone/context'
import { editsFor } from '../store/doc-change'
import { askLine, failureLine, nameIn, pageOf, type ThreadView } from '../store/views'
import { foldMade, type SideOf } from './side-of'
import { DeviceLabel, DevicePanel } from './DevicePanel'
import { DocView } from './DocView'
import { I } from './icons'
import { TitleMk } from './Mark'
import { MergeButton } from './MergeButton'
import { SIDE_ROW } from './pane-classes'
import { pullRef, resultDetail, resultTitle } from './result-text'
import { usedLine, useBotUses } from './bot-uses'
import { AddSchedule, CheckIn, NoSchedule, ScheduleLine, SchedulePanel } from './Schedules'
import { ResultIcon } from './ResultIcon'
import { Section } from './SideSection'
import { SidePane } from './SidePane'
import { Tip } from './Tip'
import { PublishBox } from './publish/PublishBox'
import { PublishedSections } from './publish/PublishedSections'
import { Summary } from './Tray'

// A thread page's side column (design 026 4.3): what waits on the person here and under it, the
// threads under it with their state, its schedules, and what it made, with its thing's Doc. A device,
// a schedule or the Doc, opened, shows in its place.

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
  const shown = useS((s) => (s.device?.page === thread.id ? s.device.sid : null))
  const docOpen = useS((s) => s.doc === thread.id)
  const openId = useS((s) => (s.schedule?.page === thread.id ? s.schedule.id : null))
  const schedule = side.schedules.find((s) => s.id === openId)
  const all = useS((s) => s.rows.result)
  const deviceOf = useMemo(() => (shown ? [...all.values()].filter((r) => r.sessionId === shown) : null), [all, shown])
  const openDevice = shown ? deviceOf?.filter((r) => r.type === 'device').pop() : undefined
  // A thread whose only side is its device shows the device, as before there were sections.
  const alone = !side.needs.length && !side.under && !side.doc && !side.schedules.length && side.made.every((m) => m.result.type === 'device')
  const device = openDevice ?? (alone ? side.device : null)
  const view: 'device' | 'doc' | 'schedule' | 'sections' = device ? 'device' : docOpen ? 'doc' : schedule ? 'schedule' : 'sections'
  const back = view !== 'sections' && !alone
  const close = () => (view === 'doc' ? surface.closeDoc() : view === 'schedule' ? surface.closeSchedule() : surface.closeDevice())

  return (
    <SidePane
      view={view}
      sheet={sheet}
      onBack={back ? close : undefined}
      title={view === 'device' ? <DeviceLabel /> : view === 'doc' ? 'Doc' : view === 'schedule' ? 'Schedule' : thread.bot ? 'In this bot' : thread.thing ? 'In this thing' : 'In this thread'}
    >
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
    </SidePane>
  )
}

function Sections({ thread, side }: { thread: ThreadView; side: SideOf }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const under = useUnder(thread.id)
  const chat = useChat(thread.id)
  const me = useS((s) => s.me)
  const published = thread.session.published === true && thread.session.owner.id === me
  // The tray under the chat is the conversation's; what the bot says of itself stands here (design 028 8.3).
  const about = chat !== thread.id ? thread.session.page?.summary : null
  const [doneOpen, setDoneOpen] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)
  const [allOpen, setAllOpen] = useState(false)
  const { kept, folded } = foldMade(side.made.filter((m) => m.visible))
  const hidden = side.made.filter((m) => !m.visible)
  const doc = side.doc && (
    <Pressable type="button" className={SIDE_ROW} onClick={() => surface.openDoc()}>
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
      <PublishBox bot={thread} />
      {thread.bot && doc}
      {published && <PublishedSections bot={thread} />}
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
              className={cn(SIDE_ROW, 'text-muted-foreground text-xs')}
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
            <ScheduleLine key={s.id} s={s} className={SIDE_ROW} />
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
              className={cn(SIDE_ROW, 'text-muted-foreground text-xs')}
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
              className={cn(SIDE_ROW, 'text-muted-foreground text-xs')}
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
      {thread.bot && !published && <Used bot={thread.id} />}
      <Highlights sid={chat ?? thread.id} />
      {/* What the bot did when no one was talking to it is not in the conversation: here, quietly (design 028 8.3). */}
      {chat !== null && chat !== thread.id && (
        <Pressable
          type="button"
          data-own
          className={cn(SIDE_ROW, 'text-muted-foreground mt-3 text-xs')}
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

// The connections and repositories the bot was seen to use, for its owner (design 031 3.4).
function Used({ bot }: { bot: string }) {
  const own = useS((s) => s.rows.session.get(bot)?.owner.id === s.me)
  const { used, more, loading, reading, failed, showMore } = useBotUses(bot, own)
  if (!own || reading || (failed && !used.length)) return null
  return (
    <Section title="Has used">
      {!used.length && <p className="text-muted-foreground px-2 py-1 text-xs text-pretty">Nothing yet. What it reads and the accounts it acts through show here.</p>}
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
        <Pressable type="button" className={cn(SIDE_ROW, 'text-muted-foreground text-xs')} disabled={loading} onClick={showMore}>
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
            className={cn(SIDE_ROW, 'flex-1 group-hover/hl:pr-8')}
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

function Child({ t, end }: { t: ThreadView; end?: ReactNode }) {
  const surface = useSurface()
  return (
    <span className="flex min-w-0 items-center gap-1">
      <Pressable type="button" className={cn(SIDE_ROW, 'flex-1')} onClick={() => surface.openThread(t.id)} data-mark={t.mark ?? ''}>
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
  const phone = useIsPhone()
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
      className={SIDE_ROW}
      onClick={() => {
        if (r.kind === 'need' || !s?.bot || r.threadId !== here)
          return surface.openThread(r.threadId, { at: r.atSeq, call: r.atCall }, r.kind === 'need' ? { need: r.id } : undefined)
        // A turn of the bot's own that stopped is not in the conversation its page shows.
        surface.openOwn()
        if (phone) surface.closePane()
      }}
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
      <Pressable type="button" className={cn(SIDE_ROW, 'flex-1')} onClick={() => surface.openResult(r)}>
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
