import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { I } from '../ui/icons'
import { List } from '../ui/List'
import { useKeptScroll } from './context'

// The sidebar of the wide layout, tucked away (work 195): it slides in over home from the left. A tap
// beside it, or back, puts it away.
export function PhoneDrawer({ open, account, me }: { open: boolean; account?: ReactNode; me?: ReactNode }) {
  const surface = useSurface()
  const ready = useS((s) => s.ready)
  const offline = useS((s) => s.status === 'offline')
  const { dark, setDark } = useTheme()
  const list = useKeptScroll('threads', (el) => el.querySelector('[data-slot="surface-list"]'))
  const name = surface.host.name ?? ''
  return (
    <div className="absolute inset-0 z-20 overflow-hidden" inert={!open} style={open ? undefined : { pointerEvents: 'none' }}>
      <button
        type="button"
        aria-label="Close"
        className={cn('absolute inset-0 bg-black/45 transition-opacity duration-250 ease-snappy motion-reduce:transition-none', !open && 'opacity-0')}
        onClick={() => surface.back()}
      />
      <aside
        aria-label="Threads"
        className={cn(
          'bg-sidebar absolute inset-y-0 left-0 flex w-[min(19.5rem,86%)] flex-col pt-[env(safe-area-inset-top)] select-none transition-transform duration-250 ease-snappy motion-reduce:transition-none',
          !open && '-translate-x-full',
        )}
      >
        {account && <div className="flex h-12 flex-none items-center px-3">{account}</div>}
        <div ref={list} className="relative flex min-h-0 flex-1 flex-col">
          {ready && <List />}
        </div>
        <div className="text-muted-foreground text-meta flex flex-none items-center gap-1 px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          {me ?? (
            <>
              {name && (
                <span className="bg-pressed text-foreground mr-1.5 ml-1 flex size-6 items-center justify-center rounded-full text-xs font-medium">
                  {name[0].toUpperCase()}
                </span>
              )}
              <span className="truncate">{name}</span>
            </>
          )}
          {offline && <span className="text-faint ml-2">Offline</span>}
          <span className="flex-1" />
          <Button variant="ghost" className="text-muted-foreground size-11" aria-label="Theme" onClick={() => setDark(!dark)}>
            {I.theme}
          </Button>
          {surface.host.signOut && (
            <Button variant="ghost" className="text-muted-foreground size-11" aria-label="Sign out" onClick={() => surface.host.signOut?.()}>
              {I.signOut}
            </Button>
          )}
        </div>
      </aside>
    </div>
  )
}
