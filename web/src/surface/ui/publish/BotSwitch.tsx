import { useS, useSurface } from '../../hooks'
import { isUnfinished } from '../../store/bot-calls'
import { cn } from '@/lib/utils'
import { slackWaits } from './bot-words'
import { useBotSlack } from './use-bot-slack'
import { useAsks } from './use-grants'

/** Something in a bot's Settings waits for its owner. */
export const Waits = ({ className }: { className?: string }) => (
  <span className={cn('flex-none', className)}>
    <span
      aria-hidden
      className="bg-status-pending block size-1.5 rounded-full"
    />
    <span className="sr-only">Something waits for you</span>
  </span>
)

/** The dot of a bot's Settings: an ask, or its Slack app. */
export function BotWaits({
  bot,
  className,
}: {
  bot: string
  className?: string
}) {
  const about = useS((s) => s.bots[bot])
  const asks = useAsks(bot)
  if (about?.endedAt) return null
  if (asks.length) return <Waits className={className} />
  // Only a published one has an app to read.
  return about?.state === 'published' && !isUnfinished(about) ? (
    <SlackWaits bot={bot} className={className} />
  ) : null
}

function SlackWaits({ bot, className }: { bot: string; className?: string }) {
  const { slack } = useBotSlack(bot)
  return slackWaits(slack) ? <Waits className={className} /> : null
}

const PART =
  'focus-visible:focus-ring inline-flex h-full items-center gap-1.5 rounded-md border border-transparent px-2 outline-none'
const ON =
  'bg-background text-foreground shadow-control dark:border-input dark:bg-input/30'

/** A bot's two faces: its chat, and its Settings, which are its About to one it is not theirs. */
export function BotSwitch({ bot, own }: { bot: string; own: boolean }) {
  const surface = useSurface()
  const settings = useS((s) => s.loc.settings)
  const part = (to: boolean, label: string) => (
    <a
      href={surface.linkOf({ thread: bot, settings: to }) ?? '#'}
      aria-current={to === settings ? 'page' : undefined}
      className={cn(PART, to === settings ? ON : 'hover:text-foreground')}
      onClick={(e) => {
        // A new tab or window is the browser's.
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        if (to === settings) return
        if (to) surface.openSettings(bot)
        else surface.openThread(bot)
      }}
    >
      {label}
      {to && own ? <BotWaits bot={bot} /> : null}
    </a>
  )
  return (
    <nav
      aria-label="This bot"
      className="bg-muted text-muted-foreground text-meta inline-flex h-7 flex-none items-center rounded-lg p-0.5 font-medium"
    >
      {part(false, 'Chat')}
      {part(true, own ? 'Settings' : 'About')}
    </nav>
  )
}
