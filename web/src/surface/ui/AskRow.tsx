import type { AskRow as AskRowT } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useA, useAreas, useSecond } from '../areas-hooks'
import { askButtons, leftAlone, needKey, sessionAskLine, workTitle, type NeedItem } from '../store/area-views'
import { left, ms } from '../store/times'
import { focusBox } from './Box'
import { I } from './icons'
import { WorkMark } from './WorkMark'

// An ask, drawn once (design 025 sections 5.2 and 5.4): its line, what it
// blocks, its buttons with the recommended one first, and what happens when
// it is left alone. An answer is held for ten seconds, folded to one line
// with Undo, before it is sent. Shared by "where things stand" and "Needs
// you"; a suggestion (a quiet ask) is the same row without the amber mark.

export function AskCard({
  item,
  selected,
  tab,
  showArea,
}: {
  item: NeedItem
  selected: boolean
  // This row is its list's one tab stop.
  tab?: boolean
  // "Needs you" lists across areas: name the area beside the work.
  showArea?: boolean
}) {
  const areas = useAreas()
  const id = needKey(item)
  const select = () => areas.select(selected ? null : { kind: 'ask', id })
  if (item.from === 'session') return <SessionAsk item={item} selected={selected} />
  if (item.held) return <HeldAnswer ask={item.ask} label={item.held.label} until={item.held.until} />
  return <OrgAsk ask={item.ask} selected={selected} tab={tab} showArea={showArea} onSelect={select} />
}

const CARD = 'bg-card group/ask relative rounded-lg border transition-colors data-sel:border-[color-mix(in_oklab,var(--foreground)_28%,transparent)]'

function Where({ ask, showArea }: { ask: AskRowT; showArea?: boolean }) {
  const work = useA((s) => (ask.workId ? s.rows.work.get(ask.workId) : undefined))
  const area = useA((s) => s.rows.area.get(ask.areaId ?? work?.areaId ?? ''))
  const text = [showArea ? area?.name : null, work ? workTitle(work) : !showArea ? `${area?.name ?? 'This area'}'s own` : null].filter(Boolean).join(' · ')
  return text ? <span className="text-faint text-meta ml-auto max-w-[40%] flex-none truncate pl-3">{text}</span> : null
}

function OrgAsk({
  ask,
  selected,
  tab,
  showArea,
  onSelect,
  quiet,
}: {
  ask: AskRowT
  selected: boolean
  tab?: boolean
  showArea?: boolean
  onSelect(): void
  quiet?: boolean
}) {
  const areas = useAreas()
  const now = useA((s) => s.now)
  const buttons = askButtons(ask)
  const soon = left(ms(ask.dueAt) ?? 0, now)
  return (
    <li className={CARD} data-sel={selected ? '' : undefined} data-ask={ask.id}>
      <button
        type="button"
        className="flex w-full items-baseline gap-2.5 rounded-t-lg px-4 pt-3 pb-1 text-left outline-none focus-visible:bg-row-hover"
        aria-expanded={selected}
        tabIndex={selected || tab ? 0 : -1}
        onClick={onSelect}
      >
        {quiet ? (
          <span className="text-faint w-3.5 flex-none text-center">+</span>
        ) : (
          <WorkMark mark="yours" className="translate-y-px self-center" />
        )}
        <span className="text-strong min-w-0 font-medium">{ask.line}</span>
        <Where ask={ask} showArea={showArea} />
      </button>
      <div className="pr-4 pb-3 pl-[2.375rem]">
        {ask.why && <p className="text-muted-foreground">{ask.why}</p>}
        <div className="mt-2.5 flex flex-wrap items-center gap-2 max-[700px]:flex-col max-[700px]:items-stretch">
          {buttons.map((b, i) => (
            <Button
              key={b.id}
              size="sm"
              variant={b.recommended && !quiet ? 'default' : 'outline'}
              title={b.detail}
              onClick={() => areas.answer(ask.id, { choice: b.id }, b.label)}
            >
              {b.label}
              {selected && i < 4 && <Kbd className={cn('ml-1', b.recommended && !quiet && 'bg-transparent text-inherit opacity-70')}>{i + 1}</Kbd>}
            </Button>
          ))}
          {buttons.length === 0 && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (!selected) onSelect()
                focusBox()
              }}
            >
              {ask.type === 'look' ? 'Say what you think' : 'Type the answer'}
            </Button>
          )}
          {!quiet && (
            <span className="text-faint text-meta ml-1 max-[700px]:ml-0">
              left alone: {leftAlone(ask, now)}
              {soon ? ` · ${soon}` : ''}
            </span>
          )}
        </div>
      </div>
    </li>
  )
}

// A quiet ask raised by the area's session, or by a work's: a suggestion.
export function SuggestionCard({ ask, selected, tab }: { ask: AskRowT; selected: boolean; tab?: boolean }) {
  const areas = useAreas()
  const held = useA((s) => s.held[ask.id])
  if (held) return <HeldAnswer ask={ask} label={held.label} until={held.until} />
  return (
    <OrgAsk ask={ask} selected={selected} tab={tab} quiet onSelect={() => areas.select(selected ? null : { kind: 'ask', id: ask.id })} />
  )
}

// An answer in its ten-second hold: one line, with Undo.
function HeldAnswer({ ask, label, until }: { ask: AskRowT; label: string; until: number }) {
  const areas = useAreas()
  const now = useSecond(true)
  const secs = Math.max(0, Math.ceil((until - now) / 1000))
  return (
    <li className={cn(CARD, 'flex min-h-11 items-center gap-2.5 px-4 py-2')} data-ask={ask.id} data-held="">
      <span className="text-muted-foreground inline-flex size-3.5 flex-none items-center justify-center">{I.check}</span>
      <span className="text-muted-foreground min-w-0 truncate">
        {ask.line} <span className="text-strong font-medium">{label}</span>
      </span>
      <span className="flex-1" />
      <span className="text-faint text-meta flex-none tabular-nums">sends in {secs}s</span>
      <Button size="sm" variant="outline" onClick={() => areas.undoAnswer(ask.id)}>
        Undo <Kbd className="ml-1">Z</Kbd>
      </Button>
    </li>
  )
}

// A harness ask of a session (an approval, a plan, a secret): it holds a
// running turn, and is answered in the work's conversation.
function SessionAsk({ item, selected }: { item: Extract<NeedItem, { from: 'session' }>; selected: boolean }) {
  const areas = useAreas()
  const work = useA((s) => (item.session.workId ? s.rows.work.get(item.session.workId) : undefined))
  const command = typeof item.ask.approval?.command === 'string' ? item.ask.approval.command : null
  return (
    <li className={CARD} data-sel={selected ? '' : undefined} data-ask={item.ask.id}>
      <div className="flex items-baseline gap-2.5 px-4 pt-3 pb-1">
        <WorkMark mark="yours" className="translate-y-px self-center" />
        <span className="text-strong min-w-0 font-medium">{sessionAskLine(item.ask)}</span>
        {work && <span className="text-faint text-meta ml-auto max-w-[40%] flex-none truncate pl-3">{workTitle(work)}</span>}
      </div>
      <div className="pr-4 pb-3 pl-[2.375rem]">
        {command && <code className="bg-muted text-muted-foreground block truncate rounded px-2 py-1 font-mono text-xs">{command}</code>}
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => areas.go(work ? { screen: 'focus', work: work.id } : { screen: 'sessions', filter: {}, session: item.session.id })}
          >
            Open to answer
          </Button>
          <span className="text-faint text-meta ml-1">its turn waits on this · left alone: it waits</span>
        </div>
      </div>
    </li>
  )
}
