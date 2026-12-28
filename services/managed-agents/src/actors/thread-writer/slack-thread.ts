// One Slack thread as the place `Dispatch` sends to (durable/dispatch.ts): how a call to Slack ended, and
// whether what a create made is in the thread. It keeps nothing but the bot's token, in memory.

import { slackRequest, SlackApiError } from "../../channels/slack-api.js";
import type { Call, Outside, Reply } from "../../durable/dispatch.js";
import type { SlackThread } from "./contract.js";

export interface Bot {
  token: string;
  user: string;
}

export interface ThreadAccess {
  thread: SlackThread;
  /** The bot's token and user, or null while the workspace is not connected. Asked when none is kept, and when Slack refuses the one kept. */
  bot(): Promise<Bot | null>;
  /** Whether a message is known to be another create's. */
  taken(ts: string): boolean;
  request?: typeof slackRequest;
}

const CREATES = new Set(["chat.postMessage", "chat.startStream"]);
const LIMITED = new Set(["ratelimited", "rate_limited", "http_429"]);
const TOKEN_REFUSED = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive"]);
/** Refusals that say the thread already is as asked: what an earlier try whose answer was lost left behind. */
const ALREADY: Record<string, string> = { "reactions.add": "already_reacted", "reactions.remove": "no_reaction", "chat.delete": "message_not_found" };
/** Slack's clock and ours, apart at most this much. */
const SKEW_MS = 5_000;
/** The page Slack gives an app outside its marketplace. */
const PAGE = 15;
/** What a posted message carries so that it can be told from others: `metadata`, which only the app's own reads show. */
const EVENT = "opencomputer_message";

export class SlackPlace implements Pick<Outside, "call" | "find"> {
  private bot: Bot | undefined;

  constructor(private readonly o: ThreadAccess) {}

  /** Have the token before the first call needs it. */
  async ready(): Promise<void> {
    this.bot ??= (await this.o.bot()) ?? undefined;
  }

  async call(call: Call): Promise<Reply> {
    try {
      await this.ready();
    } catch {
      return { did: "limited", ms: 1_000 }; // nothing was sent
    }
    const used = this.bot;
    if (!used) return { did: "refused", code: "not_connected" };
    const reply = await this.send(used, call);
    if (reply.did !== "refused" || !TOKEN_REFUSED.has(reply.code)) return reply;
    // The workspace may have been connected again since the token was read.
    this.bot = undefined;
    await this.ready().catch(() => undefined);
    const fresh = this.bot as Bot | undefined;
    return fresh && fresh.token !== used.token ? this.send(fresh, call) : reply;
  }

  /**
   * Read the thread from when the create was sent. A post is known by its metadata. Slack documents none for a
   * stream, so a stream is a message of ours that no other create made and that begins as this one did.
   */
  async find(key: string, call: Call, since: number): Promise<string | undefined> {
    await this.ready();
    if (!this.bot) throw new Error("not_connected");
    const { channel, ts } = this.o.thread;
    const page = await this.request()(
      this.bot.token,
      "conversations.replies",
      { channel, ts, oldest: ((since - SKEW_MS) / 1_000).toFixed(6), inclusive: true, include_all_metadata: true, limit: PAGE },
      "GET",
    );
    const user = this.bot.user;
    const ours = ((page.messages ?? []) as Read[]).filter((m) => m.ts !== ts && m.user === user);
    const found = call.method === "chat.startStream" ? ours.find((m) => m.metadata?.event_type !== EVENT && !this.o.taken(m.ts) && begins(m, call)) : ours.find((m) => m.metadata?.event_type === EVENT && m.metadata.event_payload?.key === key);
    if (!found && page.has_more) throw new Error("the thread went on past one page");
    return found?.ts;
  }

  private request(): typeof slackRequest {
    return this.o.request ?? slackRequest;
  }

  private async send(bot: Bot, { method, args }: Call): Promise<Reply> {
    try {
      const { ts } = await this.request()(bot.token, method, args);
      return { did: "done", ...(CREATES.has(method) && typeof ts === "string" ? { id: ts } : {}) };
    } catch (error) {
      if (!(error instanceof SlackApiError)) return { did: "unknown", code: "transport" };
      if (LIMITED.has(error.code)) return { did: "limited", ms: error.retryAfterMs ?? 0 };
      if (error.outcome === "uncertain") return { did: "unknown", code: error.code };
      return ALREADY[method] === error.code ? { did: "done" } : { did: "refused", code: error.code };
    }
  }
}

/** The call with what `find` knows its message by. */
export const named = (call: Call, key: string): Call =>
  call.method === "chat.postMessage" ? { ...call, args: { ...call.args, metadata: { event_type: EVENT, event_payload: { key } } } } : call;

interface Read {
  ts: string;
  user?: string;
  text?: string;
  blocks?: unknown;
  metadata?: { event_type?: string; event_payload?: { key?: unknown } };
}

/** Letters and digits only: Slack gives markdown back as its own markup. */
const plain = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "");

/** Whether a message begins with what this stream was opened with: its text, or its first card. */
function begins(m: Read, call: Call): boolean {
  const first = (call.args.chunks as { type: string; text?: string; title?: string }[] | undefined)?.[0];
  if (!first) return false;
  const all = plain(`${m.text ?? ""} ${JSON.stringify(m.blocks ?? "")}`);
  const said = plain(first.text ?? first.title ?? "");
  if (!said) return false;
  return first.type === "markdown_text" ? plain(m.text ?? "").startsWith(said) : all.includes(said);
}
