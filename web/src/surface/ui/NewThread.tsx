import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { I } from './icons'
import { startThread } from './start-thread'
import { Tip } from './Tip'

// An action, not a place: a labelled button beside Home, and in the thread's bar while the list is hidden.
export function NewThread({ className }: { className?: string }) {
  const surface = useSurface()
  return (
    <Tip label={<>New thread <Kbd>⌘⇧O</Kbd></>}>
      <Button variant="outline" size="sm" className={cn('flex-none gap-1 px-2.5', className)} aria-label="New thread" onClick={() => startThread(surface)}>
        {I.plus}New
      </Button>
    </Tip>
  )
}
