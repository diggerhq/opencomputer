// One place in Slack (a thread, or a direct message) as the place `Dispatch` sends to (durable/dispatch.ts):
// how a call to Slack ended, and whether what a create made is there. It keeps nothing but the bot's token, in memory,
// leased for at most five seconds from lookup start for a published bot. The main app keeps its original cache.

import { fileCalls, type SlackFile } from "../../../../../computer/contracts/slack/file-calls.js";
import { fixedLength } from "../../attachments/store.js";
import { slackRequest, SlackApiError } from "../../channels/slack-api.js";
import type { Call, Outside, Reply } from "../../durable/dispatch.js";
import { RetryAfter } from "../../durable/outbox.js";
import type { SlackThread } from "./contract.js";

export interface Bot {
  token: string;
  user: string;
}

export interface ThreadAccess {
  thread: SlackThread;
  /** The bot's token and user, or null while the workspace is not connected. Asked when none is kept, and when Slack refuses the one kept. */
  bot(): Promise<Bot | null>;
  background?(work: Promise<void>): void;
  lookupFailed?(): void;
  /** Whether a message is known to be another create's. */
  taken(ts: string): boolean;
  request?: typeof slackRequest;
  /** For a file's bytes, which go to a URL Slack names. */
  fetch?: typeof fetch;
}

export const BOT_LEASE_MS = 5_000;
const CREATES = new Set(["chat.postMessage", "chat.startStream"]);
const SHARE = "files.completeUploadExternal";
/** How long to wait for bytes the session's machine is still storing. */
const STORING_MS = 10 * 60_000;
/** They are asked for again after a fifth of the time waited so far, so that is the most the asking adds. */
const askAgain = (waited: number) => Math.min(2_000, Math.max(50, waited / 5));
/** A file's way to Slack: this, and what its size takes at 100 KB/s, as the runner's. */
const UPLOAD_MS = 30_000;
const LIMITED = new Set(["ratelimited", "rate_limited", "http_429"]);
const TOKEN_REFUSED = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive"]);
/** Refusals that say the thread already is as asked: what an earlier try whose answer was lost left behind. */
const ALREADY: Record<string, string> = { "reactions.add": "already_reacted", "reactions.remove": "no_reaction", "chat.delete": "message_not_found" };
/**
 * Slack's clock and ours, apart at most this much: our first answer to a thread was never less than 0.42 s after its
 * own time (649 threads, 60 days). It is kept short because another writer's stream this long before a lost start,
 * opened with the same words, would be taken for it.
 */
const SKEW_MS = 1_000;
/** The page Slack gives an app outside its marketplace. */
const PAGE = 15;
/** What a posted message carries so that it can be told from others: `metadata`, which only the app's own reads show. */
const EVENT = "opencomputer_message";

export class SlackPlace implements Pick<Outside, "call" | "find"> {
  private bot: Bot | undefined;
  private expires = 0;
  private detached = false;
  private looking?: Promise<void>;

  constructor(private readonly o: ThreadAccess) {}

  /** Called immediately before using the token, including after a wait for file bytes or another history page. */
  private current(): Bot | undefined {
    if (this.o.thread.bot === undefined) return this.bot;
    const left = this.expires - Date.now();
    if (left <= 0) this.bot = undefined;
    else if (this.bot && left <= BOT_LEASE_MS / 2 && !this.looking) {
      const work = this.refresh().catch(() => undefined);
      this.o.background?.(work);
    }
    return this.bot;
  }

  async ready(): Promise<void> {
    if (this.o.thread.bot === undefined) {
      this.bot ??= (await this.o.bot()) ?? undefined;
      return;
    }
    if (!this.current() && !(this.detached && Date.now() < this.expires)) await this.refresh();
  }

  /** A slow lookup cannot grant another five seconds when it answers. An expired answer is never installed. */
  async refresh(): Promise<void> {
    if (this.o.thread.bot === undefined) return this.ready();
    if (this.looking) return this.looking;
    const expires = Date.now() + BOT_LEASE_MS;
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("bot lookup expired")), BOT_LEASE_MS);
    });
    this.looking = Promise.race([this.o.bot(), timeout]).then((bot) => {
      if (Date.now() >= expires) throw new Error("bot lookup expired");
      this.detached = bot === null;
      this.bot = bot ?? undefined;
      this.expires = expires;
    }).catch((error) => {
      this.o.lookupFailed?.();
      throw error;
    }).finally(() => {
      clearTimeout(timer);
      this.looking = undefined;
    });
    return this.looking;
  }

  call(call: Call, current: () => boolean = () => true): Promise<Reply> {
    return this.asBot((bot) => current() ? this.send(bot, call) : Promise.resolve({ did: "refused", code: "stale" }));
  }

  /**
   * Put a file's bytes at Slack, which shows nobody anything until the file is shared: a try whose end is unknown is
   * made again from the start, and Slack drops what was never shared. Its id is the answer's. The log says a file is
   * shared before its bytes are stored, so they may be a while.
   */
  upload(file: SlackFile, stored: () => Promise<ReadableStream | null>): () => Promise<Reply> {
    const from = Date.now();
    return () =>
      this.asBot(async (bot) => {
        const bytes = await stored().catch(() => null);
        const waited = Date.now() - from;
        if (!bytes) return waited < STORING_MS ? { did: "limited", ms: askAgain(waited), storing: true } : { did: "refused", code: "not_stored" };
        // The app may have gone while the bytes were waited for.
        const current = this.o.thread.bot === undefined ? bot : this.current();
        const reply: Reply = current ? await this.put(current, file, bytes) : { did: "limited", ms: 1 };
        if (!bytes.locked) await bytes.cancel().catch(() => undefined);
        return reply;
      });
  }

  private async put(bot: Bot, file: SlackFile, bytes: ReadableStream): Promise<Reply> {
    const [{ method, args }] = fileCalls(file, { channel: this.o.thread.channel }, "");
    let asked: Record<string, unknown>;
    try {
      asked = await this.request()(bot.token, method, args, "GET"); // Slack takes no JSON here
    } catch (error) {
      return ended(method, error);
    }
    const { upload_url: url, file_id: id } = asked;
    if (typeof url !== "string" || typeof id !== "string") return { did: "unknown", code: "no_upload_url" };
    const { bytes: length } = file.attachment;
    const sized = fixedLength(length);
    const over = new AbortController();
    void bytes.pipeTo(sized.writable, { signal: over.signal }).catch(() => undefined); // the request fails with it
    try {
      const response = await (this.o.fetch ?? fetch)(url, { method: "POST", body: sized.readable, signal: AbortSignal.timeout(UPLOAD_MS + Math.ceil(length / 100)) });
      await response.body?.cancel();
      if (response.ok) return { did: "done", id };
      return { did: response.status < 500 && response.status !== 429 ? "refused" : "unknown", code: `upload_http_${response.status}` };
    } catch {
      return { did: "unknown", code: "transport" };
    } finally {
      over.abort(); // Slack may answer without reading it all
    }
  }

  private async asBot(attempt: (bot: Bot) => Promise<Reply>): Promise<Reply> {
    try {
      if (!this.current()) await this.ready();
    } catch {
      return { did: "limited", ms: 1_000 }; // nothing was sent
    }
    const used = this.current();
    if (!used) return { did: "refused", code: "not_connected" };
    const reply = await attempt(used);
    if (reply.did !== "refused" || !TOKEN_REFUSED.has(reply.code)) return reply;
    // The workspace may have been connected again since the token was read.
    if (this.bot === used) this.bot = undefined;
    try {
      await this.ready();
    } catch {
      return this.o.thread.bot === undefined ? reply : { did: "limited", ms: 1_000 };
    }
    const fresh = this.current();
    return fresh && fresh.token !== used.token ? attempt(fresh) : reply;
  }

  /**
   * Read the thread, or the top level of a direct message, from when the create was sent. A post is known by its
   * metadata. Slack documents none for a stream, so a stream is a message of ours that no other create made and that
   * begins as this one did. A shared file is known by its id, or by its title when an instance before this one uploaded
   * it under another.
   */
  async find(key: string, call: Call, since: number): Promise<string | undefined> {
    await this.ready();
    const first = this.current();
    if (!first) throw new Error("not_connected");
    const { channel } = this.o.thread;
    // Where the call was sent, which in a direct message is its turn's to say.
    const ts = (call.args.thread_ts as string | undefined) ?? this.o.thread.ts;
    const { user } = first;
    const ours: Read[] = [];
    let cursor = "";
    for (let n = 0; ; n++) {
      if (n > 0 && !this.current()) await this.ready();
      const current = this.current();
      if (!current || current.user !== user) throw new Error("not_connected");
      const page = await this.request()(
        current.token,
        ts === null ? "conversations.history" : "conversations.replies",
        { channel, ...(ts === null ? {} : { ts }), oldest: ((since - SKEW_MS) / 1_000).toFixed(6), inclusive: true, include_all_metadata: true, limit: PAGE, ...(cursor ? { cursor } : {}) },
        "GET",
      ).catch((error: unknown) => {
        if (error instanceof SlackApiError && LIMITED.has(error.code)) throw new RetryAfter("replies limited", error.retryAfterMs || 1_000);
        throw error;
      });
      if (!Array.isArray(page.messages)) throw new Error("missing replies");
      ours.push(...(page.messages as Read[]).filter((m) => m.ts !== ts && m.user === user));
      const next = (page.response_metadata as { next_cursor?: string } | undefined)?.next_cursor;
      if (!next && !page.has_more) break;
      if (!next || n >= 9) throw new Error("incomplete replies");
      cursor = next;
    }
    if (call.method === SHARE) {
      const files = ours.flatMap((m) => m.files ?? []);
      const { id, title } = shared(call.args);
      if (files.some((f) => f.id === id)) return id;
      return unique(files.filter((f) => f.title === title && !this.o.taken(f.id)).map((f) => f.id));
    }
    if (call.method === "chat.startStream") {
      return unique(ours.filter((m) => m.metadata?.event_type !== EVENT && !m.files && !this.o.taken(m.ts) && begins(m, call)).map((m) => m.ts));
    }
    return ours.find((m) => m.metadata?.event_type === EVENT && m.metadata.event_payload?.key === key)?.ts;
  }

  private request(): typeof slackRequest {
    return this.o.request ?? slackRequest;
  }

  private async send(bot: Bot, { method, args }: Call): Promise<Reply> {
    try {
      const { ts } = await this.request()(bot.token, method, args);
      if (method === SHARE) return { did: "done", id: shared(args).id };
      return { did: "done", ...(CREATES.has(method) && typeof ts === "string" ? { id: ts } : {}) };
    } catch (error) {
      return ended(method, error);
    }
  }
}

function ended(method: string, error: unknown): Reply {
  if (!(error instanceof SlackApiError)) return { did: "unknown", code: "transport" };
  if (LIMITED.has(error.code)) return { did: "limited", ms: error.retryAfterMs ?? 0 };
  if (error.outcome === "uncertain") return { did: "unknown", code: error.code };
  return ALREADY[method] === error.code ? { did: "done" } : { did: "refused", code: error.code };
}

const shared = (args: Record<string, unknown>) => (args.files as [{ id: string; title: string }])[0];

function unique(ids: string[]): string | undefined {
  if (ids.length > 1) throw new Error("ambiguous Slack create");
  return ids[0];
}

/** The call with what `find` knows its message by. */
export const named = (call: Call, key: string): Call =>
  call.method === "chat.postMessage" ? { ...call, args: { ...call.args, metadata: { event_type: EVENT, event_payload: { key } } } } : call;

interface Read {
  ts: string;
  user?: string;
  text?: string;
  blocks?: unknown;
  files?: { id: string; title?: string }[];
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
  const text = plain(m.text ?? "");
  return first.type === "markdown_text" ? text.length > 0 && (text.startsWith(said) || said.startsWith(text)) : all.includes(said);
}
