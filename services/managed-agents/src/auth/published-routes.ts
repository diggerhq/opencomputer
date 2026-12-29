// What a published bot's session may call with its key (design 031 3.2): this list, and nothing else. A route added
// anywhere is refused to it until someone adds it here. Its turns, its threads, its needs and its results go over the
// host's socket, not by this key, so the list is short; and each route on it answers from what the bot was given, or,
// for the last one, asks its owner for more (design 031 5).
//
// The platform's door reads it (edge/session-key-door.ts).

const ROUTES: readonly (readonly [method: string, path: RegExp])[] = [
  ["POST", /^\/v1\/mcp$/],
  ["GET", /^\/v1\/connections$/],
  ["POST", /^\/v1\/connections\/[a-z0-9_-]+\/fetch$/],
  // A file sent to it in Slack, by the pass its delivery carried (http/api/slack-file.ts): the session's own only.
  ["POST", /^\/v1\/computer\/sessions\/cs_[0-9a-z]+\/slack-file$/],
  ["POST", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/asks$/],
];

/** `path` as the platform has it, with its `/v1`. */
export const publishedMayCall = (method: string, path: string): boolean => ROUTES.some(([m, p]) => m === method && p.test(path));
