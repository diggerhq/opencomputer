// A pass to one Slack file (design 029, S5): what lets a session's machine fetch a file sent to it without holding the
// bot token. It is the file's address and the token, sealed for one session until a time; http/api/slack-file.ts opens
// it and streams the file from Slack. The token is inside, so that route asks no object for it before the first byte.
//
// Made as a delivery is sent, for each try anew, and kept nowhere: not in the log, a table or a log line. A pass is
// worth its file to whoever also holds that session's key, until it ends, and nothing to anyone else.

import { seal, unseal } from "../crypto/seal.js";
import type { SlackTurnInput } from "./turn-input.js";

/**
 * How long a pass opens its file. The runner asks as it takes the message: this covers a harness that is starting and
 * the wait behind the message before. A download that has begun is not cut off by it.
 */
export const FILE_PASS_MS = 10 * 60_000;

/** What a pass says, as it is sealed. */
export interface SlackFilePass {
  url: string;
  token: string;
  /** Slack's file is itself HTML, so an HTML answer is not its sign-in page. */
  html: boolean;
  /** Epoch ms. */
  exp: number;
}

export interface PassHolder {
  organizationId: string;
  sessionId: string;
}

const contextOf = (to: PassHolder) => `${to.organizationId}\0${to.sessionId}`;

/** Where the bot token may go: Slack's file hosts, over https. The URL of a file object is not trusted to be one. */
export function slackHosted(url: string): boolean {
  const u = URL.canParse(url) ? new URL(url) : undefined;
  return u?.protocol === "https:" && /(^|\.)(slack\.com|slack-gov\.com|slack-files\.com)$/.test(u.hostname);
}

/** The files of a turn that its machine downloads: the message's own and the held messages'. */
export const filesOf = (turn: Pick<SlackTurnInput, "files" | "context">) => [
  ...(turn.files ?? []),
  ...(turn.context ?? []).flatMap((held) => (held.ok ? held.messages.flatMap((m) => m.slackFiles ?? []) : [])),
];

/** A pass per file, by file id. One that is not on Slack's hosts (a Google Drive link) gets none. */
export async function filePasses(files: ReturnType<typeof filesOf>, token: string, to: PassHolder, key: string | undefined, now = Date.now()): Promise<Record<string, string>> {
  const made = files.map(async (file): Promise<[string, string][]> => {
    const url = file.url_private_download ?? file.url_private;
    if (!url || !slackHosted(url)) return [];
    const pass: SlackFilePass = { url, token, html: file.mimetype === "text/html", exp: now + FILE_PASS_MS };
    return [[file.id, await seal(JSON.stringify(pass), key, "slack-file-pass", contextOf(to))]];
  });
  return Object.fromEntries((await Promise.all(made)).flat());
}

/** What a pass says, to the session it was made for. `invalid`: not a pass, or another session's: the two look the same. */
export async function openFilePass(sealed: string, to: PassHolder, key: string | undefined, now = Date.now()): Promise<SlackFilePass | "invalid" | "expired"> {
  let pass: SlackFilePass;
  try {
    pass = JSON.parse(await unseal(sealed, key, "slack-file-pass", contextOf(to))) as SlackFilePass;
  } catch {
    return "invalid";
  }
  return pass.exp > now ? pass : "expired";
}
