// What a published bot's session may call with its key (design 031 3.2): this list, and nothing else. A route added
// anywhere is refused to it until someone adds it here. Its turns, its threads, its needs and its results go over the
// host's socket, not by this key, so the list is short; and each route on it answers from what the bot was given.
//
// Two doors read it: the platform's (edge/index.ts) and the edge's mount (cloudflare-workers/api-edge), which imports it
// from here. So this file imports nothing.

const ROUTES: readonly (readonly [method: string, path: RegExp])[] = [
  ["POST", /^\/v1\/mcp$/],
  ["GET", /^\/v1\/connections$/],
  ["POST", /^\/v1\/connections\/[a-z0-9_-]+\/fetch$/],
];

/** `path` as the platform has it, with its `/v1`. */
export const publishedMayCall = (method: string, path: string): boolean => ROUTES.some(([m, p]) => m === method && p.test(path));
