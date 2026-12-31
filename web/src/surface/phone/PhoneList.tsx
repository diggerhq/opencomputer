import { Pressable } from '@/components/ui/pressable'
import { cn } from '@/lib/utils'
import { useList, useS, useSurface } from '../hooks'
import { openTops, type ThreadView } from '../store/views'
import { once } from '../ui/press'

// The phone's list (work 195, mock 3): thread titles and nothing else, a dot on those that wait on the
// person, and Earlier at the end. Bots, Team, Scheduled and Done are behind the avatar (PhoneDrawer).
export function PhoneList() {
  const list = useList()
  const open = useS((s) => s.loc.thread)
  const earlierOpen = useS((s) => s.earlierOpen)
  const surface = useSurface()
  const tops = openTops(list).filter((t) => !t.bot)
  const earlier = list.earlier.length + list.earlierMore
  return (
    <div data-slot="surface-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pt-1 pb-4">
      {tops.map((t) => (
        <Title key={t.id} t={t} on={t.id === open} />
      ))}
      {!tops.length && <p className="text-muted-foreground px-4 py-3 text-phone-meta">No threads yet.</p>}
      {earlier > 0 && (
        <Pressable
          type="button"
          aria-expanded={earlierOpen}
          className="text-muted-foreground active:bg-row-hover block w-full rounded-xl px-4 py-3 text-left text-phone-meta outline-none"
          onClick={() => surface.toggleEarlier()}
        >
          Earlier
        </Pressable>
      )}
      {earlierOpen && list.earlier.map((t) => <Title key={t.id} t={t} on={t.id === open} quiet />)}
    </div>
  )
}

function Title({ t, on, quiet }: { t: ThreadView; on: boolean; quiet?: boolean }) {
  const surface = useSurface()
  const waits = t.mark === 'needs' || t.mark === 'failed'
  return (
    <Pressable
      type="button"
      aria-current={on ? 'page' : undefined}
      className={cn(
        'active:bg-row-hover flex w-full items-center gap-3 rounded-xl px-4 py-3 text-left text-phone outline-none',
        on && 'bg-row-hover',
        quiet || (t.state !== 'working' && !waits && !t.unread) ? 'text-muted-foreground' : 'text-foreground',
      )}
      onPointerDown={() => void surface.ahead(t.id)}
      onClick={() => once(() => surface.openThread(t.id))}
    >
      <span className="min-w-0 flex-1 truncate">{t.title}</span>
      {waits && <span aria-label="Needs you" className="bg-foreground size-2 flex-none rounded-full" />}
    </Pressable>
  )
}
