import { useState } from 'react'
import { ArrowUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { I } from '../ui/icons'
import { keepFocus, once } from '../ui/press'
import { BoxPanel } from './BoxPanel'
import { useHold } from './hold'

// Send on a phone, and Stop in its place while there is nothing to send (work 195). The other ways to
// send, which the wide layout has as ⌘Enter and a button, are beside it while writing, and on holding it.
export function PhoneSend({ ready, stops, onSend, onStop, onElsewhere, beside = false }: {
  ready: boolean
  // It is Stop now.
  stops: boolean
  onSend: (now?: boolean) => void
  // While the agent works.
  onStop?: () => void
  onElsewhere?: () => void
  // The mic stands before it, and takes the free space; with nothing to send, the mic stands alone (mock 3).
  beside?: boolean
}) {
  const surface = useSurface()
  const [open, setOpen] = useState(false)
  const ways = !!(onStop || onElsewhere)
  const more = ready && ways
  // The agent finished meanwhile, say: gone, not back with the next message.
  if (open && !more) setOpen(false)
  useHold('[data-more-ways]', () => {
    surface.host.tick?.()
    setOpen(true)
  })
  const way = (label: string, hint: string, run: () => void) => (
    <Button
      variant="ghost"
      size="row"
      className="flex-col items-start gap-0"
      onClick={() =>
        once(() => {
          setOpen(false)
          run()
        })
      }
    >
      {label}
      <span className="text-muted-foreground text-meta">{hint}</span>
    </Button>
  )
  return (
    <BoxPanel
      open={open}
      onOpenChange={setOpen}
      label="Other ways to send"
      trigger={
        <>
        {ways && (
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              tone="muted"
              className={cn('relative order-3 hidden flex-none after:absolute after:-inset-y-1.5 after:inset-x-0 writing:inline-flex', beside ? 'ml-0.5' : 'ml-auto')}
              aria-label="Other ways to send"
              disabled={!more}
              onMouseDown={keepFocus}
            >
              {I.chevUp}
            </Button>
          </PopoverTrigger>
        )}
        <Button
          variant={ready ? 'default' : 'secondary'}
          size="icon"
          shape="pill"
          className={cn('relative order-3 m-0.5 flex-none touch-manipulation select-none [-webkit-touch-callout:none] after:absolute after:-inset-1.5', beside ? 'ml-0.5' : 'ml-auto', ways && 'writing:ml-0.5', beside && !ready && !stops && 'hidden')}
          aria-label={stops ? 'Stop' : 'Send'}
          data-more-ways={more || undefined}
          disabled={!ready && !stops}
          onMouseDown={keepFocus}
          onClick={() => once(() => (stops ? onStop?.() : onSend()))}
        >
          {stops ? I.stop : <ArrowUp />}
        </Button>
        </>
      }
    >
      {onStop && way('Stop and send', 'It stops what it is doing and reads this now', () => onSend(true))}
      {onElsewhere && way('Send elsewhere', 'Not for this thread: a model picks one, or starts one', onElsewhere)}
    </BoxPanel>
  )
}
