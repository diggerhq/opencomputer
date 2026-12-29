import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { useS, useSurface, useThread } from '../../hooks'
import type { ThreadView } from '../../store/views'
import { NoBox } from './NoBox'
import { PublishDialog } from './PublishDialog'

/** Where the box would be, on a bot whose publishing did not finish: the way to finish it, or to take it away. */
export function Unfinished({
  bot,
  onRemove,
}: {
  bot: ThreadView
  onRemove: () => void
}) {
  const surface = useSurface()
  const from = useThread(useS((s) => s.bots[bot.id]?.publishedFrom ?? null))
  const [open, setOpen] = useState(false)
  // Publishing the private one again finishes this one.
  const source = from && !from.done ? from : null
  return (
    <NoBox
      title="Not published yet."
      end={
        <span className="phone:flex-col-reverse phone:items-stretch flex flex-none items-center gap-1.5">
          <Button size="choice" variant="ghost" onClick={onRemove}>
            Remove
          </Button>
          {source ? (
            <Button size="choice" onClick={() => setOpen(true)}>
              Publish…
            </Button>
          ) : null}
        </span>
      }
    >
      {source
        ? 'Publishing stopped part way, so nobody can talk to it. Publish again to finish.'
        : 'Publishing stopped part way, and the bot it was made from is gone.'}
      {open && source ? (
        <PublishDialog
          bot={source}
          onClose={() => {
            setOpen(false)
            // It may have been finished from somewhere else meanwhile: then this says so.
            void surface.readBots()
          }}
        />
      ) : null}
    </NoBox>
  )
}
