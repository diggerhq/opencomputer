import { useState } from 'react'
import { ArrowUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { I } from '../ui/icons'
import { keepFocus, once } from '../ui/press'
import { BoxPanel } from './BoxPanel'
import { useHold } from './hold'

// Send on a phone, and Stop in its place while there is nothing to send (work 195). Held, it has the other
// ways to send, which the wide layout has as ⌘Enter and a button.
export function PhoneSend({ ready, stops, onSend, onStop, onElsewhere }: {
  ready: boolean
  // It is Stop now.
  stops: boolean
  onSend: (now?: boolean) => void
  // While the agent works.
  onStop?: () => void
  onElsewhere?: () => void
}) {
  const surface = useSurface()
  const [open, setOpen] = useState(false)
  const more = ready && !!(onStop || onElsewhere)
  // The agent finished meanwhile, say: gone, not back with the next message.
  if (open && !more) setOpen(false)
  useHold('[data-more-ways]', () => {
    surface.host.tick?.()
    setOpen(true)
  })
  const way = (label: string, hint: string, run: () => void) => (
    <Button
      variant="ghost"
      className="h-auto w-full flex-col items-start gap-0 rounded-lg px-3 py-2 text-left font-normal whitespace-normal"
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
        <Button
          variant={ready ? 'default' : 'secondary'}
          size="icon"
          shape="pill"
          className="relative order-3 m-0.5 ml-auto flex-none touch-manipulation select-none [-webkit-touch-callout:none] after:absolute after:-inset-1.5"
          aria-label={stops ? 'Stop' : 'Send'}
          data-more-ways={more || undefined}
          disabled={!ready && !stops}
          onMouseDown={keepFocus}
          onClick={() => once(() => (stops ? onStop?.() : onSend()))}
        >
          {stops ? I.stop : <ArrowUp />}
        </Button>
      }
    >
      {onStop && way('Stop and send', 'It stops what it is doing and reads this now', () => onSend(true))}
      {onElsewhere && way('Send elsewhere', 'Not for this thread: a model picks one, or starts one', onElsewhere)}
    </BoxPanel>
  )
}
