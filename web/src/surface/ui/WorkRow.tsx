import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useA, useAreas } from '../areas-hooks'
import { STATE_LABEL, workLine, workProgress, workTitle, type WorkView } from '../store/area-views'
import { clock, daysAgo, ms } from '../store/times'
import { SuggestionCard } from './AskRow'
import { MenuButton, type MenuItem } from './MenuButton'
import { resultTitle } from './result-text'
import { WorkMark } from './WorkMark'

// A piece of work as one line (design 025 section 5.2): a mark, the title, a
// line, and the right edge. Selected, it opens by one line: what is next,
// what it made, its suggestions, a Focus button and the row's menu. Shared by
// "where things stand", "Needs you" (finished work) and the foot line's lists.

export const GROUP = 'divide-y overflow-hidden rounded-lg border bg-card'

// "Changed since you looked": a tint, with a dot and a hidden word.
const TINT = 'bg-[color-mix(in_oklab,var(--live,#1264A3)_7%,transparent)]'

function Progress({ w }: { w: WorkView }) {
  const p = workProgress(w)
  if (!p) return null
  if (p === 'working_out') return <span className="text-faint text-meta flex-none">working it out</span>
  return (
    <span className="text-faint text-meta flex flex-none items-center gap-1.5 tabular-nums">
      <span className="bg-foreground/10 relative h-1 w-10 overflow-hidden rounded-full" aria-hidden>
        <span className="absolute inset-y-0 left-0 rounded-full bg-[var(--live,#1264A3)]" style={{ width: `${Math.round((p.done / p.of) * 100)}%` }} />
      </span>
      {p.done} of {p.of}
    </span>
  )
}

export function workMenu(areas: ReturnType<typeof useAreas>, w: WorkView): MenuItem[] {
  const id = w.work.id
  const ended = w.state === 'ended'
  const items: MenuItem[] = [{ label: 'Focus', onSelect: () => areas.go({ screen: 'focus', work: id }) }]
  if (w.state === 'finished') items.push({ label: 'Done', onSelect: () => areas.done(id) })
  if (ended || w.lapsed) items.push({ label: 'Reopen', onSelect: () => areas.reopen(id) })
  if (!ended && !w.work.keep) items.push({ label: 'Keep', onSelect: () => areas.keep(id) })
  items.push(
    { label: 'Sessions', onSelect: () => areas.go({ screen: 'sessions', filter: { work: id } }) },
    {
      label: 'Copy link',
      onSelect: () => void navigator.clipboard?.writeText(`${location.origin}${location.pathname.replace(/\/a\/.*$/, '')}/w/${id}`),
    },
  )
  if (!ended) items.push('sep', { label: 'Drop', danger: true, onSelect: () => areas.drop(id) })
  return items
}

export function WorkRow({ w, selected, tab }: { w: WorkView; selected: boolean; tab?: boolean }) {
  const areas = useAreas()
  const now = useA((s) => s.now)
  const lastFocus = useA((s) => s.recent.find((r) => r.work === w.work.id && r.why === 'focus')?.at)
  const id = w.work.id
  const line = workLine(w)
  const finished = w.state === 'finished'
  const focusedAt = ms(lastFocus)
  const newest = w.made[0]
  return (
    <li
      data-work={id}
      data-sel={selected ? '' : undefined}
      data-changed={w.changed ? '' : undefined}
      className={cn('group/row relative transition-colors', w.changed && TINT, selected && 'bg-row-selected')}
    >
      <div className={cn('flex min-h-11 items-center gap-2.5 pr-3 pl-4', !selected && 'hover:bg-row-hover')}>
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2.5 self-stretch py-2 text-left outline-none focus-visible:underline max-[700px]:flex-wrap max-[700px]:gap-y-0"
          aria-expanded={selected}
          tabIndex={selected || tab ? 0 : -1}
          onClick={() => areas.select(selected ? null : { kind: 'work', id })}
        >
          <WorkMark mark={w.mark} />
          <span className="text-strong flex-none truncate font-medium max-[700px]:max-w-[calc(100%-2rem)] sm:max-w-[45%]">{workTitle(w.work)}</span>
          {w.work.keep && <span className="text-faint text-xs">kept</span>}
          <Progress w={w} />
          <span className="text-muted-foreground min-w-0 flex-1 truncate max-[700px]:basis-full max-[700px]:pl-6">
            {w.changed && <span className="sr-only">changed since you looked. </span>}
            <span className="sr-only">{STATE_LABEL[w.state]}. </span>
            {line}
          </span>
        </button>
        {finished ? (
          <Button size="sm" variant="outline" className="flex-none" onClick={() => areas.done(id)}>
            Done{selected && <Kbd className="ml-1">E</Kbd>}
          </Button>
        ) : (
          w.right && (
            <span className={cn('text-meta flex-none tabular-nums', w.late ? 'text-status-pending' : 'text-faint')}>
              {w.state === 'working' && !w.late && <span className="sr-only">you hear next at </span>}
              {w.right}
            </span>
          )
        )}
      </div>

      {selected && (
        <div className="flex flex-col gap-2 pr-3 pb-3 pl-[2.625rem]">
          <dl className="text-muted-foreground grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            {w.work.next && (
              <>
                <dt className="text-faint">Next</dt>
                <dd className="min-w-0">{w.work.next}</dd>
              </>
            )}
            {w.made.length > 0 && newest && (
              <>
                <dt className="text-faint">Made</dt>
                <dd className="min-w-0 truncate">
                  {w.made.length} · newest: {resultTitle(newest)}
                </dd>
              </>
            )}
            {focusedAt !== null && daysAgo(focusedAt, now) === 0 && (
              <>
                <dt className="text-faint">Seen</dt>
                <dd>in focus until {clock(focusedAt)}</dd>
              </>
            )}
          </dl>
          {w.suggested.length > 0 && (
            <ul aria-label="Suggestions" className="flex flex-col gap-2">
              {w.suggested.map((a) => (
                <SuggestionCard key={a.id} ask={a} selected={false} />
              ))}
            </ul>
          )}
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => areas.focusSelected()}>
              Focus <Kbd className="ml-1">O</Kbd>
            </Button>
            <MenuButton label="More for this work" items={() => workMenu(areas, w)} />
            {w.sessions.total > 1 && (
              <span className="text-faint text-meta ml-auto">
                {w.sessions.running} of {w.sessions.total} sessions running
              </span>
            )}
          </div>
        </div>
      )}
    </li>
  )
}
