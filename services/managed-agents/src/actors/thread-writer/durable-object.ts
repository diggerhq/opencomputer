// ThreadWriterDurableObject (design 029 3.5, S4): one per Slack thread. See contract.ts.
// It keeps which session a thread shows and sends the platform's own posts; the feed comes onto this class, and
// drives a `Show` (show.ts) whose calls go through the same `dispatch`.

import { DurableObject } from "cloudflare:workers";

import { attachmentKey, attachmentsOf, type AttachmentsEnv } from "../../attachments/store.js";
import { platformPrincipal } from "../../auth/principal.js";
import { alarms } from "../../durable/alarms.js";
import { cursor } from "../../durable/cursor.js";
import { Dispatch } from "../../durable/dispatch.js";
import { migrate } from "../../durable/migrations.js";
import { errorText, owed } from "../../durable/outbox.js";
import { sqlOf, type Sql } from "../../durable/sql.js";
import type { TelemetryEnv } from "../../telemetry/gateway.js";
import { emitter } from "../../telemetry/log-emitter.js";
import { logOf, slackOf, type ActorEnv } from "../addresses.js";
import { REREAD_MS, REREAD_PURPOSE, THREAD_GROUP, type ThreadFed, type ThreadOpen, type ThreadPost, type ThreadState, type ThreadWriterRpc } from "./contract.js";
import { Fed } from "./fed.js";
import type { At, FedDelta, FedEvent, FeedOptions } from "./feed.js";
import { named, SlackPlace } from "./slack-thread.js";
import { STEPS, bind, holds, read } from "./store.js";

/** Events asked of the log in one read. */
const PAGE = 200;

/** A post's waits between tries, or Slack's Retry-After when longer: about nine minutes in all, as the Slack actor's. */
const POST_SCHEDULE = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

export class ThreadWriterDurableObject extends DurableObject<ActorEnv & TelemetryEnv & AttachmentsEnv> implements ThreadWriterRpc {
  private readonly sql: Sql;
  private place: { slack: SlackPlace; dispatch: Dispatch } | undefined;
  private org: string | undefined;
  private readonly emit = emitter("thread-writer", () => ({ org: this.org }), {
    env: () => this.env,
    waitUntil: (promise) => this.ctx.waitUntil(promise),
    dims: () => ({ surface: "slack" }),
  });

  private readonly fed: Fed;

  constructor(ctx: DurableObjectState, env: ActorEnv & TelemetryEnv & AttachmentsEnv) {
    super(ctx, env);
    this.sql = sqlOf(ctx.storage);
    migrate(this.sql, STEPS);
    // An object that wakes to the feed, not to `open`, says whose it is all the same.
    this.org = read(this.sql)?.org;
    this.fed = new Fed({
      sql: this.sql,
      emit: this.emit,
      log: (session, after) => this.log(session, after),
      place: (state) => this.to(state.org, state.thread),
      stored: async (state, attachment) => (await attachmentsOf(this.env)?.read(attachmentKey(state.org, state.session, attachment))) ?? null,
      // The fact itself is S3's (`delivery.failed`, appended by the machine): until it is built the loss is said here.
      lost: async (_state, key, lost) => {
        this.emit("thread.lost", { key, what: lost.what, code: lost.code }, "warn");
        return { type: "done" };
      },
    });
  }

  async open(input: ThreadOpen): Promise<void> {
    // One commit, before the turn has output: a message that text opens then waits for no write (`ahead`).
    const platform = this.sql.transaction(() => {
      const was = read(this.sql);
      bind(this.sql, input);
      this.org = input.org;
      // The fold is there before the turn's first event; one that begins now has missed nothing.
      this.fed.opened(input.session, was?.session !== input.session, input.seq);
      // What is said from here on may be lost: the log is read again while the turn runs (the outbox's alarm, shared).
      alarms.set(this.sql, REREAD_PURPOSE, Date.now() + REREAD_MS);
      if (read(this.sql)?.holder !== "platform") return false;
      this.to(input.org, input.surface.thread).dispatch.ahead();
      return true;
    });
    // The token too is there before the first text needs it.
    if (platform) this.ctx.waitUntil(this.to(input.org, input.surface.thread).slack.ready().catch(() => undefined));
  }

  async events(input: ThreadFed & { events: FedEvent[] }): Promise<void> {
    this.fed.events(input);
  }

  async deltas(input: ThreadFed & { deltas: FedDelta[] }): Promise<void> {
    this.fed.deltas(input);
  }

  async committed(input: ThreadFed & { seq: number }): Promise<void> {
    this.fed.committed(input);
  }

  /** The session's log after a place in it, as the feed reads it. A place the log does not have: where it still agrees. */
  private async log(session: string, after: At): ReturnType<FeedOptions["log"]> {
    const org = this.org ?? read(this.sql)?.org;
    if (org === undefined) throw new Error("the thread shows no session");
    const page = await logOf(this.env, session).events({ after: cursor.encode("e", [after.epoch, after.seq]), limit: PAGE }, platformPrincipal(org));
    const place = (text: string | null): At | undefined => {
      const parts = text === null ? null : (cursor.read("e", text) as [number, number] | null);
      return parts ? { epoch: parts[0], seq: parts[1] } : undefined;
    };
    if (page.ok) {
      const at = place(page.cursor);
      if (!at) throw new Error("the log's cursor is not read");
      return { epoch: at.epoch, events: page.events as FedEvent[], more: page.hasMore };
    }
    const reset = page.error === "reset" ? place(page.cursor) : undefined;
    if (!reset) throw new Error(`the log is not read: ${page.error}`);
    return { reset };
  }

  async post(input: ThreadPost): Promise<void> {
    const { key, method } = input;
    if (method === "chat.postMessage" && key === undefined) throw new Error("a posted message needs a key");
    owed.add(this.sql, { group: THREAD_GROUP, ...(key === undefined ? {} : { key: `post:${key}` }), call: "post", body: input, schedule: POST_SCHEDULE });
    this.ctx.waitUntil(this.sendOwed());
  }

  override async alarm(): Promise<void> {
    await alarms.run(this.sql, Date.now(), {
      owed: () => this.sendOwed(),
      [REREAD_PURPOSE]: async () => {
        if (await this.fed.reread()) alarms.set(this.sql, REREAD_PURPOSE, Date.now() + REREAD_MS);
      },
    });
  }

  async state(): Promise<ThreadState | null> {
    return read(this.sql);
  }

  private sendOwed(): Promise<void> {
    return owed
      .run(
        this.sql,
        async (_call, body) => {
          const { org, thread, method, args, key } = body as ThreadPost;
          const call = { method, args };
          const refused = await this.to(org, thread).dispatch.owed(key === undefined ? call : named(call, `post:${key}`), key === undefined ? undefined : `post:${key}`);
          if (refused !== undefined) this.emit("thread.post_refused", { method, code: refused }, "warn");
        },
        Date.now(),
        this.emit,
      )
      .catch((error: unknown) => this.emit("thread.owed_failed", { message: errorText(error) }, "warn"));
  }

  /** The thread in Slack, and the one queue to it. One object is one thread, so they are made once. */
  private to(org: string, thread: ThreadOpen["surface"]["thread"]): { slack: SlackPlace; dispatch: Dispatch } {
    if (this.place) return this.place;
    this.org = org;
    const slack = new SlackPlace({
      thread,
      bot: async () => {
        const { slack: connected } = await slackOf(this.env, org).forHost();
        return connected ? { token: connected.botToken, user: connected.botUserId } : null;
      },
      taken: (ts) => dispatch.made(ts),
    });
    const dispatch: Dispatch = new Dispatch(this.sql, {
      call: (call) => slack.call(call),
      find: (key, call, since) => slack.find(key, call, since),
      holds: (generation) => holds(this.sql, generation),
      recovered: (found) => this.emit("thread.recovered", { found }),
    });
    return (this.place = { slack, dispatch });
  }
}
