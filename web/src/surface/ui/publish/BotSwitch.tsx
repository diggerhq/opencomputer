import { useQuery } from '@tanstack/react-query'
import { useS, useSurface, useThread } from '../../hooks'
import { cn } from '@/lib/utils'
import { slackWaits } from './bot-words'
import { githubWaits } from './github-words'
import { useOpenAsks } from './use-ask'
import { botGitHubQuery } from './use-bot-github'
import { botSlackQuery } from './use-bot-slack'
import { standingOf } from './who-sees'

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

/** The dot of a bot's Settings: an ask among its rows, or its app in Slack or on GitHub. */
export function BotWaits({
  bot,
  className,
}: {
  bot: string
  className?: string
}) {
  const surface = useSurface()
  const thread = useThread(bot)
  const about = useS((s) => s.bots[bot])
  const open = !!thread && standingOf(thread, about) === 'open'
  const asks = useOpenAsks(bot)
  // Read once: its Settings reads them again, into the same place, whenever that is open.
  const once = {
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    // Only a published one has an app.
    enabled: open && about?.state === 'published',
  }
  const { data: slack } = useQuery({ ...botSlackQuery(surface, bot), ...once })
  const { data: github } = useQuery({
    ...botGitHubQuery(surface, bot),
    ...once,
  })
  return open &&
    (asks.length ||
      slackWaits(slack ?? null) ||
      githubWaits(github ?? null)) ? (
    <Waits className={className} />
  ) : null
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
