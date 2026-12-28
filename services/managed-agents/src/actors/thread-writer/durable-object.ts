// ThreadWriterDurableObject (design 029 3.5, S4): one per Slack thread. See contract.ts.
// It keeps which session a thread shows and sends the platform's own posts; the feed comes onto this class, and
// drives a `Show` (show.ts) whose calls go through the same `dispatch`.

import { DurableObject } from "cloudflare:workers";

import { alarms } from "../../durable/alarms.js";
import { Dispatch } from "../../durable/dispatch.js";
import { migrate } from "../../durable/migrations.js";
import { errorText, owed } from "../../durable/outbox.js";
import { sqlOf, type Sql } from "../../durable/sql.js";
import type { TelemetryEnv } from "../../telemetry/gateway.js";
import { emitter } from "../../telemetry/log-emitter.js";
import { slackOf, type ActorEnv } from "../addresses.js";
import { THREAD_GROUP, type ThreadOpen, type ThreadPost, type ThreadState, type ThreadWriterRpc } from "./contract.js";
import { LOST } from "./lost.js";
import { named, SlackPlace } from "./slack-thread.js";
import { STEPS, bind, holds, read } from "./store.js";

/** A post's waits between tries, or Slack's Retry-After when longer: about nine minutes in all, as the Slack actor's. */
const POST_SCHEDULE = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

export class ThreadWriterDurableObject extends DurableObject<ActorEnv & TelemetryEnv> implements ThreadWriterRpc {
  private readonly sql: Sql;
  private place: { slack: SlackPlace; dispatch: Dispatch } | undefined;
  private org: string | undefined;
  private readonly emit = emitter("thread-writer", () => ({ org: this.org }), {
    env: () => this.env,
    waitUntil: (promise) => this.ctx.waitUntil(promise),
    dims: () => ({ surface: "slack" }),
  });

  constructor(ctx: DurableObjectState, env: ActorEnv & TelemetryEnv) {
    super(ctx, env);
    this.sql = sqlOf(ctx.storage);
    migrate(this.sql, STEPS);
  }

  async open(input: ThreadOpen): Promise<void> {
    // One commit, before the turn has output: a message that text opens then waits for no write (`ahead`).
    const platform = this.sql.transaction(() => {
      bind(this.sql, input);
      if (read(this.sql)?.holder !== "platform") return false;
      this.to(input.org, input.surface.thread).dispatch.ahead();
      return true;
    });
    // The token too is there before the first text needs it.
    if (platform) this.ctx.waitUntil(this.to(input.org, input.surface.thread).slack.ready().catch(() => undefined));
  }

  async post(input: ThreadPost): Promise<void> {
    const { key, method } = input;
    if (method === "chat.postMessage" && key === undefined) throw new Error("a posted message needs a key");
    owed.add(this.sql, { group: THREAD_GROUP, ...(key === undefined ? {} : { key: `post:${key}` }), call: "post", body: input, schedule: POST_SCHEDULE });
    this.ctx.waitUntil(this.sendOwed());
  }

  override async alarm(): Promise<void> {
    await alarms.run(this.sql, Date.now(), { owed: () => this.sendOwed() });
  }

  async state(): Promise<ThreadState | null> {
    return read(this.sql);
  }

  private sendOwed(): Promise<void> {
    return owed
      .run(
        this.sql,
        async (owes, body) => {
          // The host's build that records `delivery.failed` is not out (029, S3), and an older one refuses it: kept until then.
          if (owes === LOST) throw new Error("no host records delivery.failed yet");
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
      call: (call, current) => slack.call(call, current),
      find: (key, call, since) => slack.find(key, call, since),
      holds: (generation) => holds(this.sql, generation),
      recovered: (found) => this.emit("thread.recovered", { found }),
    });
    return (this.place = { slack, dispatch });
  }
}
