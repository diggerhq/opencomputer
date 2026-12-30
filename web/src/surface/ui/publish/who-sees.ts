import type { Bot } from '@opencomputer/sdk/computer'
import { isUnfinished, publishedAs } from '../../store/bot-calls'
import type { State } from '../../store/surface-state'
import type { ThreadView } from '../../store/views'

// Who sees a bot's Settings, and what may be done there. The server decides each change again.

type Its = Pick<ThreadView, 'bot' | 'done'> & {
  session: Pick<ThreadView['session'], 'id' | 'published'> & {
    owner: { id: string }
  }
}

/** Whether this is the reader's own bot, whose Settings they see. `visitor`: the other member whose chat with a bot it is. */
export const isOwnBot = (
  t: Its | undefined,
  me: string,
  visitor: string | null,
): boolean =>
  !!t &&
  t.session.owner.id === me &&
  visitor === null &&
  (t.bot || t.session.published === true)

/** `unknown`: not read yet, so nothing is offered. `half`: its publishing is not finished. */
export type Standing = 'unknown' | 'open' | 'half' | 'closed'

export function standingOf(
  t: Pick<ThreadView, 'done'>,
  about: Bot | undefined,
): Standing {
  if (t.done || about?.endedAt) return 'closed'
  if (!about) return 'unknown'
  return isUnfinished(about) ? 'half' : 'open'
}

/** Whether the reader can publish it: their own private one, not published yet. */
export const mayPublish = (
  t: Its | undefined,
  me: string,
  bots: State['bots'],
): boolean =>
  !!t &&
  t.session.owner.id === me &&
  standingOf(t, bots[t.session.id]) === 'open' &&
  bots[t.session.id]?.state === 'private' &&
  !publishedAs(bots, t.session.id)
