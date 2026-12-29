// Whether a session runs as a person or as a published bot (design 031, section 1), said by `bot` beside the spec in
// `start` and `api` (frames.ts). The gateway asks this before it sends, the host before it starts. In no hash: a runner
// is never told which it is, as nothing it does depends on it.
//
// Invariants:
// - A bot's folder is `bot-<bot id>`, and nobody else's begins so: a person's are `slack-…` and `user-…`. (The subject,
//   `bot:<bot id>`, is no folder's name: a mount's source has no colon.)
// - The owner's folder, the owner's id and `bot` say the same bot, or none of them says one. A bot's folder or id without
//   `bot`, from a gateway that forgot it, is refused: its session would run as a person's, with everything a person's has.
// - What came on the wire is checked, not trusted to be its type: an id becomes a folder's name.

import type { PublishedBot9 } from './frames.js';

const PREFIX = 'bot-';
const SUBJECT = 'bot:';

/** The folder of a published bot under /data/people. */
export const botDir = (id: string): string => `${PREFIX}${id}`;

export const isBotDir = (dir: string): boolean => dir.startsWith(PREFIX);

/** Why a session of `owner` is not to run as `bot` (absent: as a person). Undefined: it may. */
export function subjectRefusal(owner: { id?: string | null; dir: string }, bot: PublishedBot9 | undefined): string | undefined {
  if (!bot) {
    if (isBotDir(owner.dir)) return "a published bot's folder, and no bot named";
    return owner.id?.startsWith(SUBJECT) ? "a published bot's session, and no bot named" : undefined;
  }
  if (typeof bot.id !== 'string' || !/^[A-Za-z0-9_]+$/.test(bot.id)) return 'not the id of a bot';
  if (owner.dir !== botDir(bot.id)) return "a published bot, and another's folder";
  return owner.id === `${SUBJECT}${bot.id}` ? undefined : "a published bot, and another's session";
}
