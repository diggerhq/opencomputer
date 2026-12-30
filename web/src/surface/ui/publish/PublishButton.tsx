import { useState, type ReactNode } from 'react'
import { useSurface } from '../../hooks'
import type { ThreadView } from '../../store/views'
import { PublishDialog } from './PublishDialog'

/** Publish, wherever it is offered: draws the button it is given, and the dialog that opens. */
export function Publish({
  bot,
  children,
}: {
  bot: ThreadView
  children: (open: () => void) => ReactNode
}) {
  const surface = useSurface()
  const [open, setOpen] = useState(false)
  return (
    <>
      {children(() => setOpen(true))}
      {open ? (
        <PublishDialog
          bot={bot}
          onClose={() => {
            setOpen(false)
            // It may have been published from somewhere else meanwhile: then this says so.
            void surface.readBots()
          }}
        />
      ) : null}
    </>
  )
}
