import type { AskRow as AskRowT } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useA, useAreas } from '../areas-hooks'
import { askButtons, needKey, sessionAskLine, workTitle, type NeedItem } from '../store/area-views'
import { focusBox } from './Box'
import { WorkMark } from './WorkMark'

// An ask, drawn once (design 025 sections 5.2 and 5.4): its line, what it
// blocks, and its buttons with the recommended one first. An answer is sent
// at once. Shared by "where things stand" and "Needs you". An ask that takes
// typed words (`provide`) is answered in the box, which the button points at it.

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
}: {
  ask: AskRowT
  selected: boolean
  tab?: boolean
  showArea?: boolean
  onSelect(): void
}) {
  const areas = useAreas()
  const buttons = askButtons(ask)
  return (
    <li className={CARD} data-sel={selected ? '' : undefined} data-ask={ask.id}>
      <button
        type="button"
        className="flex w-full items-baseline gap-2.5 rounded-t-lg px-4 pt-3 pb-1 text-left outline-none focus-visible:bg-row-hover"
        aria-expanded={selected}
        tabIndex={selected || tab ? 0 : -1}
        onClick={onSelect}
      >
        <WorkMark mark="yours" className="translate-y-px self-center" />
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
              variant={b.recommended ? 'default' : 'outline'}
              title={b.detail}
              onClick={() => areas.answer(ask.id, { choice: b.id }, b.label)}
            >
              {b.label}
              {selected && i < 4 && <Kbd className={cn('ml-1', b.recommended && 'bg-transparent text-inherit opacity-70')}>{i + 1}</Kbd>}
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
              Type the answer
            </Button>
          )}
        </div>
      </div>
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
          <span className="text-faint text-meta ml-1">its turn waits on this</span>
        </div>
      </div>
    </li>
  )
}
