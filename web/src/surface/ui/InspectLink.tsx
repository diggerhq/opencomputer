import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { I } from './icons'
import { Tip } from './Tip'

// The way from a thread to its raw events (design 026 4.4): Inspect on that thread, at a call or a
// sequence number when one is given. Nothing where the host has no Inspect (the Mac app).
export interface InspectAt {
  sid: string
  call?: string | null
  seq?: number | null
  // With its name beside the icon (a home row's detail), not the icon alone (a thread page's header).
  label?: boolean
}

export function InspectLink(at: InspectAt) {
  const surface = useSurface()
  const host = surface.host
  if (!host.inspect) return null
  const go = () => host.inspect?.(at.sid, { call: at.call ?? null, seq: at.seq ?? null })
  if (at.label)
    return (
      <Button variant="ghost" size="xs" className="text-muted-foreground -ml-2.5 self-start" onClick={go}>
        {I.inspect}Open in Inspect
      </Button>
    )
  return (
    <Tip label="Open in Inspect">
      <Button variant="ghost" size="icon-sm" className="text-muted-foreground max-[700px]:hidden" aria-label="Open in Inspect" onClick={go}>
        {I.inspect}
      </Button>
    </Tip>
  )
}
