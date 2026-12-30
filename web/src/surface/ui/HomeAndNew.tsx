import { Pressable } from '@/components/ui/pressable'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { atHome } from '../host'
import { useList, useS, useSurface } from '../hooks'
import { I } from './icons'
import { startThread } from './start-thread'
import { Tip } from './Tip'

const HALF =
  'flex h-full items-center gap-2 px-3 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset'

// The top of the list: one control of two halves. Home, the wide one, is a place, lit while it is
// open and holding the count of what waits; New is what to do there, so it never lights.
export function HomeAndNew() {
  const surface = useSurface()
  const home = useS((s) => atHome(s.loc))
  const needsYou = useList().needsYou
  return (
    <div className="bg-background mx-2 mb-2 flex h-9 flex-none overflow-hidden rounded-lg border">
      <Pressable
        type="button"
        className={cn(
          HALF,
          'min-w-0 flex-1 border-r',
          home ? 'bg-row-selected text-strong' : 'text-muted-foreground hover:bg-row-hover',
        )}
        data-nav="home"
        aria-current={home ? 'page' : undefined}
        onClick={() => surface.openHome()}
      >
        {I.home}Home
        {needsYou > 0 && (
          <span
            className="bg-status-pending-bg text-status-pending ml-auto rounded-full px-1.5 text-xs leading-[1.125rem] font-semibold tabular-nums"
            aria-label={`${needsYou} need you`}
          >
            {needsYou}
          </span>
        )}
      </Pressable>
      <Tip label={<>New thread <Kbd>⌘⇧O</Kbd></>}>
        <Pressable
          type="button"
          className={cn(HALF, 'hover:bg-row-hover flex-none font-medium')}
          aria-label="New thread"
          onClick={() => startThread(surface)}
        >
          {I.plus}New
        </Pressable>
      </Tip>
    </div>
  )
}
