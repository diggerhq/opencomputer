import { useState } from 'react'
import { Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { useS, useSurface } from '../../hooks'
import { publishedAs, unfinishedOf } from '../../store/bot-calls'
import type { ThreadView } from '../../store/views'
import { I } from '../icons'
import { SIDE_ROW } from '../pane-classes'
import { Section } from '../SideSection'
import { PublishDialog } from './PublishDialog'

/** On a private bot's page, to its owner: who can talk to it, and the way to publish it, or the bot it was published as. */
export function PublishBox({ bot }: { bot: ThreadView }) {
  const surface = useSurface()
  const [open, setOpen] = useState(false)
  const mine = useS((s) => bot.session.owner.id === s.me)
  const known = useS((s) => s.bots[bot.id])
  const made = useS((s) => publishedAs(s.bots, bot.id))
  const half = useS((s) => !!unfinishedOf(s.bots, bot.id))
  if (!mine || bot.done || known?.state !== 'private') return null
  if (made)
    return (
      <Section title="Published as">
        <Pressable
          type="button"
          className={SIDE_ROW}
          onClick={() => surface.openThread(made.id)}
        >
          <span className="text-muted-foreground flex-none">{I.people}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate">{made.name ?? bot.title}</span>
            <span className="text-muted-foreground block truncate text-xs">
              The one other people talk to
            </span>
          </span>
        </Pressable>
      </Section>
    )
  return (
    <div className="mx-2 mb-2 rounded-lg border px-3 py-2.5">
      <p className="text-sm font-medium">Only you can talk to it</p>
      <p className="text-muted-foreground mt-0.5 text-xs text-pretty">
        {half
          ? 'Publishing it stopped part way. Publish again to finish.'
          : 'Publish it and your team can too, in the app and in Slack.'}
      </p>
      <Button
        size="sm"
        variant="outline"
        className="mt-2.5"
        phone="act"
        onClick={() => setOpen(true)}
      >
        <Users /> Publish…
      </Button>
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
    </div>
  )
}
