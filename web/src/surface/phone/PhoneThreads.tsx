import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { I } from '../ui/icons'
import { List } from '../ui/List'
import { useKeptScroll } from './context'

// The app's list, as a screen of its own (work 195).
export function PhoneThreads() {
  const surface = useSurface()
  const ref = useKeptScroll('threads', (el) => el.querySelector('[data-slot="surface-list"]'))
  return (
    <div ref={ref} className="bg-sidebar absolute inset-0 flex flex-col pt-[calc(0.5rem+env(safe-area-inset-top))]">
      <Button variant="ghost" className="text-muted-foreground mx-2 min-h-11 justify-start gap-2.5 px-2.5 font-normal" onClick={() => surface.openStart()}>
        {I.compose}New thread
      </Button>
      <List />
    </div>
  )
}
