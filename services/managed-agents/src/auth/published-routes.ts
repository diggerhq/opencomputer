// What a published bot's session may call with its key (design 031 3.2): these routes, and nothing else. A route added
// anywhere is refused to it until someone adds it here, by name: no row covers what is below or beside it.
//
// The platform's door reads it (edge/session-key-door.ts), and api-edge, for what it answers before forwarding. The
// door says only which routes; each still judges which thread, result or need the caller may name (org/who-may.ts).

type Route = readonly [method: string, path: RegExp];

/** Services, answered from what the bot itself was given. */
const GRANTED: readonly Route[] = [
  ["POST", /^\/v1\/mcp$/],
  ["GET", /^\/v1\/connections$/],
  ["POST", /^\/v1\/connections\/[a-z0-9_-]+\/fetch$/],
];

/**
 * What its runner calls for it: the tools a conversation needs to be a bot's. Its turns, checkouts, previews and tokens
 * go over the host's socket, not by this key.
 *
 * Not here, though the runner has the tool: posting to Slack and handing files to it, a list or search of the
 * organization's threads, tracks, devices, moving a bot, and undoing or routing a person's work.
 */
const RUNNER: readonly Route[] = [
  // Threads: read, start one beneath it, tell and stop one it started.
  ["POST", /^\/v1\/computer\/sessions$/],
  ["GET", /^\/v1\/computer\/sessions\/[a-z0-9_]+$/],
  ["GET", /^\/v1\/computer\/sessions\/[a-z0-9_]+\/events$/],
  ["POST", /^\/v1\/computer\/sessions\/[a-z0-9_]+\/turns$/],
  ["POST", /^\/v1\/computer\/sessions\/[a-z0-9_]+\/interrupt$/],
  // The files of its conversation: those it was sent, and those it sends.
  ["GET", /^\/v1\/computer\/sessions\/[a-z0-9_]+\/attachments$/],
  ["GET", /^\/v1\/computer\/sessions\/[a-z0-9_]+\/attachments\/[a-z0-9_]+\/url$/],
  ["PUT", /^\/v1\/computer\/sessions\/[a-z0-9_]+\/attachments\/[a-z0-9_]+$/],
  ["POST", /^\/v1\/computer\/sessions\/[a-z0-9_]+\/attachments\/[a-z0-9_]+\/complete$/],
  ["POST", /^\/v1\/computer\/sessions\/[a-z0-9_]+\/attachments\/[a-z0-9_]+\/fail$/],
  // A file sent to it in Slack, by the pass its delivery carried (http/api/slack-file.ts): the session's own only.
  ["POST", /^\/v1\/computer\/sessions\/cs_[0-9a-z]+\/slack-file$/],
  // Where it stands: what it was started with, its summary, its Doc, what is beneath it.
  ["GET", /^\/v1\/computer\/work\/overview$/],
  ["GET", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/start$/],
  ["GET", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/links$/],
  ["GET", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/page$/],
  ["PUT", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/page$/],
  ["GET", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/doc$/],
  ["PUT", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/doc$/],
  // What it says to its person: a need, a result, that something is ready or done.
  ["PUT", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/attention$/],
  ["POST", /^\/v1\/computer\/work\/needs\/[a-z0-9_]+\/withdraw$/],
  ["PUT", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/ready$/],
  ["PUT", /^\/v1\/computer\/work\/results\/[a-z0-9_]+$/],
  ["PUT", /^\/v1\/computer\/work\/results\/[a-z0-9_]+\/review$/],
  ["POST", /^\/v1\/computer\/work\/proposals$/],
  // Its owner, asked for what it cannot reach (design 031 5).
  ["POST", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/asks$/],
  // Its threads' names, places and ends, and its schedules.
  ["PUT", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/title$/],
  ["PUT", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/track$/],
  ["PUT", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/done$/],
  ["DELETE", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/done$/],
  ["POST", /^\/v1\/computer\/work\/done$/],
  ["POST", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/schedules$/],
  ["POST", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/schedules\/[a-z0-9_]+$/],
  ["POST", /^\/v1\/computer\/work\/threads\/[a-z0-9_]+\/schedules\/[a-z0-9_]+\/end$/],
];

const on = (routes: readonly Route[]) => (method: string, path: string): boolean => routes.some(([m, p]) => m === method && p.test(path));

export const PUBLISHED_ROUTES: readonly Route[] = [...GRANTED, ...RUNNER];

/** `path` as the platform has it, with its `/v1`. */
export const publishedMayCall = on(PUBLISHED_ROUTES);
/** Of those, the routes answered from the session's grants. */
export const readsGrants = on(GRANTED);
