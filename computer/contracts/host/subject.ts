// Whether a session runs as a person or as a published bot (design 031, section 1), said by `bot` beside the spec in
// `start` and `api` (frames.ts). The gateway asks this before it sends, the host before it starts. In no hash: a runner
// is never told which it is, as nothing it does depends on it.
//
// Invariants:
// - A bot's folder is `bot-<bot id>`, and nobody else's begins so: a person's are `slack-…` and `user-…`. (The subject,
//   `bot:<bot id>`, is no folder's name: a mount's source has no colon.)
// - The two are said together or not at all. A bot's folder without `bot`, from a gateway that forgot it, is refused:
//   its session would run as a person's, with everything a person's has.

import type { PublishedBot9 } from './frames.js';

const PREFIX = 'bot-';

/** The folder of a published bot under /data/people. */
export const botDir = (id: string): string => `${PREFIX}${id}`;

export const isBotDir = (dir: string): boolean => dir.startsWith(PREFIX);

/** Why a session of `dir` is not to run as `bot` (absent: as a person). Undefined: it may. */
export function subjectRefusal(dir: string, bot: PublishedBot9 | undefined): string | undefined {
  if (!bot) return isBotDir(dir) ? "a published bot's folder, and no bot named" : undefined;
  if (!/^[A-Za-z0-9_]+$/.test(bot.id)) return 'not the id of a bot';
  return dir === botDir(bot.id) ? undefined : "a published bot, and another's folder";
}
