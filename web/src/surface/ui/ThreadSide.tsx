import type { ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { DeviceLabel, DevicePanel } from './DevicePanel'
import { I } from './icons'
import { SidePane, SideTab } from './SidePane'
import { Tip } from './Tip'

// A thread's side pane, beside its conversation: today one tab, Device, while
// the thread has a device (DevicePanel). The frame, its width and its `]` are
// SidePane's, shared with the track's pane (TrackSide.tsx).

export function ThreadSide({
  device,
  results,
  sheet,
  onSheet,
}: {
  device: ResultRow
  results: ResultRow[]
  sheet: boolean
  onSheet: (open: boolean) => void
}) {
  const surface = useSurface()
  return (
    <SidePane
      name="device"
      sheet={sheet}
      onSheet={onSheet}
      rail={
        <Tip label="Device" side="left">
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label="Device"
            onClick={() => surface.toggleSide()}
          >
            {I.device}
          </Button>
        </Tip>
      }
      tabs={
        <SideTab on>
          <DeviceLabel />
        </SideTab>
      }
    >
      <DevicePanel device={device} results={results} />
    </SidePane>
  )
}
