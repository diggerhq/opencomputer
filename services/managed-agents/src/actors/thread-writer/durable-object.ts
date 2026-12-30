// ThreadWriterDurableObject (design 029 3.5, S4): one per Slack thread. See contract.ts.
// It keeps which session a thread shows and sends the platform's own posts; the feed comes onto this class, and
// drives a `Show` (show.ts) whose calls go through the same `dispatch`.

import { cardToBlockKit, cardToFallbackText } from "@chat-adapter/slack/blocks";
import { DurableObject } from "cloudflare:workers";

import { cardRenderer } from "../../../../../computer/contracts/slack/card-renderer.js";
import { attachmentKey, attachmentsOf, type AttachmentsEnv } from "../../attachments/store.js";
import { platformPrincipal } from "../../auth/principal.js";
import { alarms } from "../../durable/alarms.js";
import { cursor } from "../../durable/cursor.js";
import { Dispatch } from "../../durable/dispatch.js";
import { migrate, migrated } from "../../durable/migrations.js";
import { errorText, owed } from "../../durable/outbox.js";
import { sqlOf, type Sql } from "../../durable/sql.js";
import type { TelemetryEnv } from "../../telemetry/gateway.js";
import { emitter } from "../../telemetry/log-emitter.js";
import { cityHere } from "../../deployment-region.js";
import { computerOf, logOf, slackOf, type ActorEnv } from "../addresses.js";
import { REREAD_MS, REREAD_PURPOSE, type ThreadFed, type ThreadOpen, type ThreadPost, type ThreadState, type ThreadWriterRpc } from "./contract.js";
import { keepAsked } from "./asked.js";
import { loadCatalog } from "./card-catalog.cjs";
import { Fed } from "./fed.js";
import type { At, FedDelta, FedEvent, FeedOptions } from "./feed.js";
import { LOST, lostDue, oweLost, reportLost, sendLost, type LostRecord } from "./lost.js";
import { misplaced, owePost, sendPost, took } from "./posts.js";
import { SlackPlace } from "./slack-thread.js";
import { STEPS, bind, erase, holds, read, retired } from "./store.js";

function renderer() {
  const { standardComponentDefinitions, toCard, CardSpecError }: typeof import("@json-render/chat") = loadCatalog();
  return cardRenderer(standardComponentDefinitions, toCard, cardToBlockKit, cardToFallbackText, CardSpecError);
}

let cards: ReturnType<typeof renderer> | undefined;
function renderCard(spec: unknown) {
  cards ??= renderer();
  return cards.toSlack(spec as Parameters<typeof cards.toSlack>[0]);
}

/** Events asked of the log in one read. */
const PAGE = 200;

export class ThreadWriterDurableObject extends DurableObject<ActorEnv & TelemetryEnv & AttachmentsEnv> implements ThreadWriterRpc {
  private readonly sql: Sql;
  private place: { slack: SlackPlace; dispatch: Dispatch } | undefined;
  private org: string | undefined;
  private ready = false;
  private readonly emit = emitter("thread-writer", () => ({ org: this.org }), {
    env: () => this.env,
    waitUntil: (promise) => this.ctx.waitUntil(promise),
    dims: () => ({ surface: "slack" }),
  });

  private readonly fed: Fed;

  constructor(ctx: DurableObjectState, env: ActorEnv & TelemetryEnv & AttachmentsEnv) {
    super(ctx, env);
    this.sql = sqlOf(ctx.storage);
    // Holds nothing and reads nothing until a feed call finds the tables there (`fedNow`).
    this.fed = new Fed({
      sql: this.sql,
      emit: this.emit,
      card: renderCard,
      log: (session, after) => this.log(session, after),
      place: (state) => this.to(state),
      stored: async (state, attachment) => (await attachmentsOf(this.env)?.read(attachmentKey(state.org, state.session, attachment))) ?? null,
      // Owed to the session's log through the outbox (lost.ts), and said here, whether or not the machine ever takes it.
      lost: async (state, key, lost) => {
        this.emit("thread.lost", { key, what: lost.what, code: lost.code }, "warn");
        const surface = this.sql.exec<{ surface: string }>("SELECT surface FROM thread WHERE k = 1 AND session = ?", state.session)[0]?.surface;
        // No row: the session was deleted meanwhile, and nothing is owed to it.
        if (surface === undefined) return { type: "done" };
        const outcome = oweLost(this.sql, { org: state.org, session: state.session, surface }, key, lost);
        this.ctx.waitUntil(this.sendOwed());
        return outcome;
      },
    });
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
    // An object that wakes to the feed, not to `open`, says whose it is all the same.
    this.org = read(this.sql)?.org;
  }

  async open(input: ThreadOpen): Promise<void> {
    this.stored();
    // One commit, before the turn has output: a message that text opens then waits for no write (`ahead`).
    let lost = false;
    const platform = this.sql.transaction(() => {
      const was = read(this.sql);
      const bot = input.surface.thread.bot !== undefined;
      const refused = bind(this.sql, input);
      // A late one's turn may still be to answer. Before the feed, which may send for it at once.
      if ((!refused || refused === "late") && bot && input.asked) {
        const accepted = input.asked.filter(({ turn, dispatched }) => {
          if (this.fed.accepts(turn, dispatched)) return true;
          this.emit("thread.open_refused", { reason: "no_place", public_turn_id: turn }, "warn");
          return false;
        });
        keepAsked(this.sql, accepted);
        if (!accepted.length) return undefined;
      }
      // A later turn's is here already, and armed what this one would: taken, so that it is owed no more.
      if (refused === "late") return undefined;
      // Not this writer's session, or a deleted one: nothing is folded, armed or read for it.
      if (refused) {
        this.emit("thread.open_refused", { reason: refused }, "warn");
        return undefined;
      }
      this.org = input.org;
      lost = lostDue(this.sql, input.session);
      // The fold is there before the turn's first event; one that begins now has missed nothing.
      const live = this.fed.opened(input.session, was === null, input.head, input.turnId);
      // What is said from here on may be lost: the log is read again while the turn runs (the outbox's alarm, shared).
      alarms.set(this.sql, REREAD_PURPOSE, Date.now() + REREAD_MS);
      // An owed `open` of a turn the fold has passed and left: no message of it is still to open, so none is got ahead.
      const now = read(this.sql);
      if (!live || now?.holder !== "platform") return undefined;
      const place = this.to(now);
      place.dispatch.ahead();
      return place;
    });
    // Calls of this turn that came before it.
    if (input.asked) this.fed.placed();
    // The token too is there before the first text needs it, and is the app's that is in Slack now. Beside the turn:
    // only a send without a current lease needs the answer.
    if (platform) this.ctx.waitUntil(platform.slack.refresh().catch(() => undefined));
    // Not waited for: the turn does not wait for what an earlier one could not show.
    if (lost) this.ctx.waitUntil(this.sendOwed());
  }

  async events(input: ThreadFed & { events: FedEvent[] }): Promise<void> {
    this.fedNow()?.events(input);
  }

  async deltas(input: ThreadFed & { deltas: FedDelta[] }): Promise<void> {
    this.fedNow()?.deltas(input);
  }

  async committed(input: ThreadFed & { seq: number }): Promise<void> {
    const fed = this.fedNow();
    if (!fed) return;
    fed.committed(input);
    // The log speaks again after a silence that set the reread far off: what is said next may be the turn's last
    // word and be lost, and is then read `REREAD_MS` after it, not minutes. One alarm write per silence that ends.
    alarms.sooner(this.sql, REREAD_PURPOSE, Date.now() + REREAD_MS);
  }

  /**
   * The feed, for a call that is not `open`. None on an object nothing was opened on: one of several made and not kept
   * has no tables, and a feed call does not make them. None once the session is deleted: what the feed held goes.
   */
  private fedNow(): Fed | undefined {
    if (!this.ready) return undefined;
    if (retired(this.sql)) {
      this.fed.end();
      return undefined;
    }
    return this.fed;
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

  async post(input: ThreadPost): ReturnType<ThreadWriterRpc["post"]> {
    this.stored();
    if (retired(this.sql)) return "gone";
    const state = read(this.sql);
    // Claimed, and its `open` is still owed: it has no place to compare with yet, which is not a refusal. The caller asks again.
    if (!state && input.thread.bot !== undefined) throw new Error("the writer has no place yet");
    const wrong = misplaced(state, input);
    if (wrong) {
      this.emit("thread.post_refused", { method: input.method, code: wrong }, "warn");
      return "refused";
    }
    const before = took(this.sql, input);
    if (!before) {
      if (read(this.sql)?.holder !== "platform") return "not_holder";
      owePost(this.sql, input);
    }
    this.ctx.waitUntil(this.sendOwed());
    return before ?? "taken";
  }

  async city(): Promise<string | null> {
    return cityHere(this.env);
  }

  /**
   * The session is deleted. A stream the writer has open is stopped first, as it stands (design 029, "A writer whose
   * session is deleted"): the stop goes through the dispatch as any call, and the row and the dispatch's rows are
   * what it needs, so the writer forgets after it is answered. The caller owes this call and says it again if this
   * object goes meanwhile; the one that wakes stops what its kept fold has open.
   */
  async erase(): Promise<void> {
    this.stored();
    if (!retired(this.sql)) await this.fed.leave();
    if (!retired(this.sql)) erase(this.sql);
    this.fed.end();
  }

  override async alarm(): Promise<void> {
    if (!this.ready) return;
    // Set by what was under way when the session was deleted.
    if (retired(this.sql)) {
      this.fed.end();
      return erase(this.sql);
    }
    await alarms.run(this.sql, Date.now(), {
      owed: () => this.sendOwed(),
      place: async () => this.fed.expire(),
      [REREAD_PURPOSE]: async () => {
        // Deleted while the log was read: `erase` cleared every alarm, and none is set again.
        const wait = await this.fed.reread();
        if (wait && !retired(this.sql)) alarms.set(this.sql, REREAD_PURPOSE, Date.now() + wait);
      },
    });
    if (retired(this.sql)) return;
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
          if (owes === LOST) return sendLost(this.sql, body as LostRecord, (lost) => this.record(lost), this.emit, () => retired(this.sql));
          const post = body as ThreadPost;
          const state = read(this.sql);
          const refused = !state || misplaced(state, post) ? "wrong_place" : await sendPost(this.to(state).dispatch, post);
          if (refused !== undefined) this.emit("thread.post_refused", { method: post.method, code: refused }, "warn");
        },
        Date.now(),
        this.emit,
      )
      .catch((error: unknown) => this.emit("thread.owed_failed", { message: errorText(error) }, "warn"));
  }

  /** Asked of the machine that runs the session now. A parked one is not woken: the record waits here, until `LOST_FOR_MS`. */
  private async record({ idempotencyKey, params }: LostRecord): Promise<string | undefined> {
    const state = read(this.sql);
    // Deleted meanwhile: `erase` took the record too.
    if (!state) return undefined;
    return computerOf(this.env, state.machine).record({ idempotencyKey, params });
  }

  /** The thread in Slack, and the one queue to it: the stored one's, never a caller's. A row's place is for good, so they are made once. */
  private to({ org, thread }: ThreadState): { slack: SlackPlace; dispatch: Dispatch } {
    if (this.place) return this.place;
    this.org = org;
    const slack = new SlackPlace({
      thread,
      bot: async () => {
        if (thread.bot !== undefined) return slackOf(this.env, org).botAppToken(thread.bot, thread.team);
        const { slack: connected } = await slackOf(this.env, org).forHost();
        return connected ? { token: connected.botToken, user: connected.botUserId } : null;
      },
      background: (work) => this.ctx.waitUntil(work),
      lookupFailed: () => this.emit("thread.bot_lookup_failed", {}, "warn"),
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
