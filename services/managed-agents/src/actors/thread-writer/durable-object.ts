// ThreadWriterDurableObject (design 029 3.5, S4): one per Slack thread. See contract.ts.
// It keeps which session a thread shows and sends the platform's own posts; the feed comes onto this class, and
// drives a `Show` (show.ts) whose calls go through the same `dispatch`.

import { DurableObject } from "cloudflare:workers";

import { alarms } from "../../durable/alarms.js";
import { Dispatch } from "../../durable/dispatch.js";
import { migrate, migrated } from "../../durable/migrations.js";
import { errorText, owed } from "../../durable/outbox.js";
import { sqlOf, type Sql } from "../../durable/sql.js";
import type { TelemetryEnv } from "../../telemetry/gateway.js";
import { emitter } from "../../telemetry/log-emitter.js";
import { cityHere } from "../../deployment-region.js";
import { slackOf, type ActorEnv } from "../addresses.js";
import { type ThreadOpen, type ThreadPost, type ThreadState, type ThreadWriterRpc } from "./contract.js";
import { LOST, reportLost, sendLost, type LostRecord } from "./lost.js";
import { owePost, sendPost, took } from "./posts.js";
import { SlackPlace } from "./slack-thread.js";
import { STEPS, bind, erase, holds, read, retired } from "./store.js";

export class ThreadWriterDurableObject extends DurableObject<ActorEnv & TelemetryEnv> implements ThreadWriterRpc {
  private readonly sql: Sql;
  private place: { slack: SlackPlace; dispatch: Dispatch } | undefined;
  private org: string | undefined;
  private ready = false;
  private readonly emit = emitter("thread-writer", () => ({ org: this.org }), {
    env: () => this.env,
    waitUntil: (promise) => this.ctx.waitUntil(promise),
    dims: () => ({ surface: "slack" }),
  });

  constructor(ctx: DurableObjectState, env: ActorEnv & TelemetryEnv) {
    super(ctx, env);
    this.sql = sqlOf(ctx.storage);
    // One of several made, until it is chosen: it stores nothing before it is used (`stored`).
    if (!migrated(this.sql)) return;
    this.stored();
    // What an instance before this one still owed takes its place before anything new is asked for.
    if (owed.groups(this.sql).length) {
      // An alarm may only have failure records to report, without ever opening a Slack connection.
      this.org = this.sql.exec<{ org: string }>("SELECT org FROM thread WHERE k = 1")[0]?.org;
      ctx.waitUntil(this.sendOwed());
    }
  }

  /** Its tables, made by the first call that needs them. */
  private stored(): void {
    if (this.ready) return;
    migrate(this.sql, STEPS);
    this.ready = true;
  }

  async open(input: ThreadOpen): Promise<void> {
    this.stored();
    // One commit, before the turn has output: a message that text opens then waits for no write (`ahead`).
    const platform = this.sql.transaction(() => {
      const refused = bind(this.sql, input);
      if (refused) {
        this.emit("thread.open_refused", { reason: refused }, "warn");
        return false;
      }
      if (read(this.sql)?.holder !== "platform") return false;
      this.to(input.org, input.surface.thread).dispatch.ahead();
      return true;
    });
    // The token too is there before the first text needs it.
    if (platform) this.ctx.waitUntil(this.to(input.org, input.surface.thread).slack.ready().catch(() => undefined));
  }

  async post(input: ThreadPost): Promise<"taken" | "not_holder" | "gone"> {
    this.stored();
    if (retired(this.sql)) return "gone";
    if (!took(this.sql, input)) {
      if (read(this.sql)?.holder !== "platform") return "not_holder";
      owePost(this.sql, input);
    }
    this.ctx.waitUntil(this.sendOwed());
    return "taken";
  }

  async city(): Promise<string | null> {
    return cityHere(this.env);
  }

  async erase(): Promise<void> {
    this.stored();
    if (!retired(this.sql)) erase(this.sql);
  }

  override async alarm(): Promise<void> {
    if (!this.ready) return;
    // Set by what was under way when the session was deleted.
    if (retired(this.sql)) return erase(this.sql);
    await alarms.run(this.sql, Date.now(), { owed: () => this.sendOwed() });
    reportLost(this.sql, this.emit);
  }

  async state(): Promise<ThreadState | null> {
    return this.ready ? read(this.sql) : null;
  }

  private sendOwed(): Promise<void> {
    return owed
      .run(
        this.sql,
        async (owes, body) => {
          // The host's build that records `delivery.failed` is not out (029, S3): as an older one answers, so kept until then.
          if (owes === LOST) return sendLost(this.sql, body as LostRecord, async () => "invalid_request", this.emit, () => retired(this.sql));
          const post = body as ThreadPost;
          const refused = await sendPost(this.to(post.org, post.thread).dispatch, post);
          if (refused !== undefined) this.emit("thread.post_refused", { method: post.method, code: refused }, "warn");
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
      blind: (method) => this.emit("thread.blind_resend", { method }, "warn"),
      recovered: (found) => this.emit("thread.recovered", { found }),
    });
    return (this.place = { slack, dispatch });
  }
}
