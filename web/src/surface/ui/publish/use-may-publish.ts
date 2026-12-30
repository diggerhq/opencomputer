import { useS } from '../../hooks'
import { publishedAs } from '../../store/bot-calls'
import type { ThreadView } from '../../store/views'

/** Whether a bot is one its reader can publish: their own private one, not published yet. */
export const useMayPublish = (bot: ThreadView | undefined): boolean =>
  useS(
    (s) =>
      !!bot &&
      bot.session.owner.id === s.me &&
      !bot.done &&
      s.bots[bot.id]?.state === 'private' &&
      !publishedAs(s.bots, bot.id),
  )
