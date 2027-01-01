// Org (tracks and threads, spec 17.3 and 36.1): one per organization, binding `ORGS`, named by the
// organization's id. The logic is in this directory's modules, pure functions over `Sql`; this
// class adds the storage, the alarm and the calls out.

import { DurableObject } from "cloudflare:workers";

import { alarms } from "../../durable/alarms.js";
import type { ActorEnv } from "../addresses.js";
import { emitter } from "../../telemetry/log-emitter.js";
import type { TelemetryEnv } from "../../telemetry/gateway.js";
import { hashOf } from "../../encoding/canonical-json.js";
import { migrate } from "../../durable/migrations.js";
import { errorText, owed, type Dead } from "../../durable/outbox.js";
import { platformPrincipal, type Access, type Principal } from "../../auth/principal.js";
import type { Subject } from "../../auth/subject.js";
import { sqlOf, type Sql } from "../../durable/sql.js";
import { unavailable } from "../../durable/unavailable.js";
import { type GrantsAfter, type RepositoryRights, type StartSpec } from "../computer/contract.js";
import type { BotAudience, BotCard } from "../../api-objects/bot.js";
import type { SlackRpc } from "../slack/contract.js";
import { type AskStart, type Attachment, type AttachmentFailure, type AttachmentMeta, type AttachmentSpec, type BotEventsQuery, type BotWrite, type CreateSession, type DocRev, type FeedFrame, type GrantingInstallation, type GrantWrite, type ListQuery, type MachinePub, type MutateReply, type MutateRequest, type Occurrence, type OrgCiSettings, type OrgExport, type OrgMachine, type OrgMachinesSettings, type OrgExportTooLarge, type OrgRpc, type OrgSettings, type OrgSettingsPatch, type Overview, type Page, type PullPub, type Quoted, type RepositoriesQuery, type Repository, type RepositoryChoice, type ResultRow, type ReviewRow, type Row, type RunsQuery, type SchedulesQuery, type SessionPage, type SessionPatch, type SessionRow, type SlackAccessDefault, type Start, type SummaryPub, type ThreadLinks } from "./contract.js";
import { type Refusal, type Reply } from "../../durable/rpc-reply.js";
import { memberId, mintId } from "../../ids/session-ids.js";
import { begunOf, begunText, begunTold, begunTurn, ROUTE_DUE, routesDue } from "./actor.js";
import { cursor } from "../../durable/cursor.js";
import type { GrantKind } from "../../api-objects/bot.js";
import { macOf } from "../../crypto/seal.js";
import { askStart, gave, GIVE_CALL, toGive } from "./asks.js";
import { audienceOfBot, closedOf, closedTo, ownerOfBot, subjectOf } from "./bot-state.js";
import { recordUses, type UsedEntry } from "./bot-uses.js";
import * as grants from "./bot-grants.js";
import * as bots from "./bots.js";
import type { MembersEnv } from "./members.js";
import * as publishing from "./publish.js";
import * as feeds from "./feed.js";
import * as repositories from "./repository.js";
import { orgOut, type OrgOut } from "./out.js";
import { SCHEDULE_DUE } from "./schedule-active.js";
import * as reads from "./schedule-reads.js";
import { scheduledThread } from "./schedule-rows.js";
import { ownerGone, runAccepted } from "./schedule-turns.js";
import { runSchedules } from "./schedules.js";
import { completeFolded, START_PURGE, STEPS, turnless } from "./schema.js";
import * as sessions from "./sessions.js";
import * as surfaces from "./surfaces.js";
import { slackSurface, surfaceIdForNow, type SurfaceSpec } from "../../ids/surface-ids.js";
import { ciSettings } from "./ci-settings.js";
import { boundExtras, extraBound, machines, setMachinesAllowed } from "./machines.js";
import { accessOf } from "./access.js";
import { sessionCreatedFact, shareFact } from "./session-analytics.js";
import { capturePostHog } from "../../telemetry/posthog.js";
import * as attachments from "./attachments.js";
import { checkIn } from "./check-in.js";
import { PRIVATE_DUE, privateBots } from "./bot-state.js";
import { convertBots, slackPlaceOf } from "./conversations.js";
import { runMutation } from "./mutations/run.js";
import { HANDUP_CALL, HANDUP_CAUSE, beginHandUp, dismissOf, handUpAhead, owedAgain, retryHandUp, settleHandUp } from "./hand-up.js";
import { attachmentKey, attachmentPrefix, type AttachmentsEnv } from "../../attachments/store.js";
import { readNeed } from "./needs.js";
import { readSession, type SessionRec } from "./records.js";
import { HELD_DUE, releaseHeld } from "./unattended.js";
import { transact, wokenBy, type PublishOwed, type Tx, type WakeOwed } from "./tx.js";
import { deleteThread } from "./mutations/thread.js";
import { LINKS_DUE, linksOf, readLinks } from "./links.js";
import { pageOf } from "./page.js";
import * as work from "./work.js";

export type { OrgOut } from "./out.js";

export type OrgEnv = ActorEnv & TelemetryEnv & AttachmentsEnv & MembersEnv & {
  /** For the digest a repeated write of a bot's secret is known by (writeGrant). */
  BLUE_CHANNEL_ENCRYPTION_KEY?: string;
  SERVERLESS_AGENTS_DB?: D1Database;
  /** The edge's AccountDurableObject, addressed by the organization's id: GitHub tokens. */
  ACCOUNTS?: DurableObjectNamespace;
  /** The retired Work board's object: the knowledge repository it held, read once (org/work-index.ts). */
  WORK_INDEX?: DurableObjectNamespace;
};

/** `access`, or a bot's audience, with the WorkOS user ids (the dashboard's) in its `people` as member ids; Org checks the rest. */
async function memberIds<A extends CreateSession["access"] | BotAudience>(a: A): Promise<A> {
  if (!a || typeof a !== "object" || !Array.isArray(a.people)) return a;
  return { ...a, people: await Promise.all(a.people.map((e) => (typeof e === "string" && /^user_[0-9A-Za-z]{1,64}$/.test(e) ? memberId(e) : e))) };
}

const AGE_EVERY_MS = 60 * 60 * 1_000;

/** An export's ceiling, in characters of JSON: under what one call between objects carries, and a fraction of this object's memory. */
const EXPORT_MAX_CHARS = 24 * 1024 * 1024;
/** What an export takes: Org's own tables and `_migrations`; never SQLite's, the platform's, or the kit's other `_` tables. */
const exported = (name: string) => name === "_migrations" || !(name.startsWith("_") || name.startsWith("sqlite_"));

export class OrgDurableObject extends DurableObject<OrgEnv> implements OrgRpc {
  private store: Sql | null = null;
  /** That who is a member cannot be asked here was logged. */
  private membersUnchecked = false;
  private readonly emit = emitter("org", () => ({ org: this.ctx.id.name }), { env: () => this.env, waitUntil: (promise) => this.ctx.waitUntil(promise) });

  /** The organization's id: the object's name, else what the first principal said. */
  get org(): string {
    const name = this.ctx.id.name ?? feeds.metaOf(this.sql).org;
    if (!name) throw new Error("Org does not know its organization");
    return name;
  }

  out: OrgOut = orgOut(() => this.env, () => this.org);

  /** The object's SQL, migrated on first use. */
  protected get sql(): Sql {
    if (!this.store) {
      const store = sqlOf(this.ctx.storage);
      try {
        migrate(store, STEPS);
        // In one transaction, as a step is: what it completes (the copy to threads, for a store that counts more steps than there are) is whole or not there.
        store.transaction(() => completeFolded(store));
      } catch (error) {
        // A step that throws is rolled back, and the steps before it stay. The store is kept only once it is whole, so
        // every call fails with the step's own error until a build that can migrate it, and none runs on a store half migrated.
        this.emit("org.migrate_failed", { steps: STEPS.length, error: errorText(error) }, "error");
        throw error;
      }
      this.store = store;
    }
    return this.store;
  }

  /** Org is reached by RPC only. */
  override fetch(): Response {
    return unavailable("Org");
  }

  // ------------------------------------------------------------------ the calls out

  /** One owed call (spec 35.1). Everything is read from the rows now: a session that is gone owes nothing. */
  private async send(call: string, raw: unknown): Promise<void> {
    const sql = this.sql;
    const body = (raw ?? {}) as Record<string, unknown>;
    const sessionId = body.sessionId as string;
    switch (call) {
      case "Computer.start": {
        const s = readSession(sql, sessionId);
        if (!s) return;
        const session = sessions.apiSession(sql, s);
        const scheduledBy = scheduledThread(sql, s.run_of);
        const bot = s.subject?.slice("bot:".length);
        const at = bot === undefined ? null : slackPlaceOf(s);
        const place = at ? { id: surfaceIdForNow(s.id, "slack", s.conversation_key!), thread: { team: at.team, channel: at.channel, ts: at.thread, bot: bot! } } : null;
        const spec: StartSpec = {
          session,
          settings: session.settings,
          // The only role left (design 026) is a person's actor's, whose runner gives it its own tools (org/actor.ts).
          role: s.role === "actor" ? { name: "actor" } : null,
          ...(scheduledBy ? { scheduledBy } : {}),
          bot: bot ? { id: bot, name: readSession(sql, bot)?.title ?? null } : null,
          ...(place ? { place } : {}),
          ...(body.harness ? { harness: body.harness as string } : {}),
          ...(body.trace ? { trace: body.trace as string } : {}),
          ...(body.idle === true ? { idle: true as const } : {}),
        };
        return this.out.computer(s.machine).start(spec);
      }
      case "Computer.setAccess": {
        const s = readSession(sql, sessionId);
        const access = accessOf(sql, sessionId);
        // No machine: the stand-in for a track's lost agent (schema `standIn`), which no host has.
        if (!s || !access || s.machine === "") return;
        return this.out.computer(s.machine).setAccess(sessionId, access, sessions.adminsOf(sql));
      }
      case "Computer.setSurfaces": {
        const s = readSession(sql, sessionId);
        // A stand-in (schema `standIn`) has no machine to tell.
        if (!s || s.machine === "") return;
        return this.out.computer(s.machine).setSurfaces(sessionId, surfaces.surfacesOf(sql, sessionId));
      }
      case "Computer.endBot": {
        const bot = readSession(sql, sessionId);
        // After a write that was let in just before the end: what it gives is taken back too.
        return bot?.machine ? this.inTurn(bot.id, () => this.out.computer(bot.machine).endBot(bot.id)) : undefined;
      }
      case "Computer.gitHubIdentityChanged": {
        const bot = readSession(sql, sessionId);
        return bot?.machine ? void (await this.out.computer(bot.machine).gitHubIdentityChanged(bot.id, { revoke: true })) : undefined;
      }
      case "Computer.stop":
        if (body.machine === "") return;
        return this.out.computer((body.machine as string | undefined) ?? this.org).stop(sessionId);
      case "Computer.changed": {
        if (body.machine === "") return;
        if (body.machine !== undefined) return this.out.computer(body.machine as string).changed("org");
        // A change to the organization's state reaches every machine: the first, then each extra bound to it (work 224).
        await this.out.computer(this.org).changed("org");
        for (const extra of boundExtras(sql)) await this.out.computer(extra).changed("org");
        return;
      }
      case "Computer.bindMachine": {
        const machine = body.machine as string;
        await this.out.computer(machine).bindMachine(this.org);
        return extraBound(sql, machine);
      }
      case "SessionLog.setAccess": {
        const access = accessOf(sql, sessionId);
        if (!access) return;
        return this.out.log(sessionId).setAccess(access);
      }
      case "SessionLog.accept": {
        if (!readSession(sql, sessionId)) return;
        const runId = body.runId as string | undefined;
        if (runId !== undefined && !reads.runPending(sql, runId)) return;
        const log = this.out.log(sessionId);
        // From whom the transaction owed it (a session's creator, a patch's caller), else the platform.
        const as = (body.principal as Principal | undefined) ?? platformPrincipal(this.org);
        const result = await log.accept(as, { id: body.id as string, kind: body.kind as never, body: body.body, ...(body.trace ? { trace: body.trace as string } : {}), ...(body.cause ? { cause: body.cause as string } : {}) }, body.starts === true ? { starts: true } : {});
        if (runId !== undefined) return this.settle((tx) => runAccepted(tx, runId, result));
        // Not there, not allowed, or a bot's own thread that takes no person's turn: nothing a retry changes. Full: later.
        if (!result.ok && result.code !== "not_found" && result.code !== "forbidden" && result.code !== "idempotency_conflict" && result.code !== "refused") throw new Error(result.code);
        return;
      }
      case "SessionLog.destroy":
        return this.out.log(sessionId).destroy();
      case "Slack.sessionGone":
        return this.out.slack().sessionGone(sessionId);
      case "Slack.dropBotApp": {
        const gone = await this.out.slack().dropBotApp(platformPrincipal(this.org), sessionId);
        // Slack did not take it out just now, or is still making it. That one ends: an attempt is `creating` for two
        // minutes at the most (bot-apps.ts, rowOf), then `unknown`, which is forgotten here at the next try.
        if (!gone.ok) throw new Error(gone.code);
        return;
      }
      case "Account.dropBotGitHub":
        return void (await this.out.account()?.gitHubApps().remove(sessionId));
      case "Slack.askOwner": {
        const need = readNeed(sql, body.needId as string);
        const bot = readSession(sql, sessionId);
        // Answered in the app meanwhile, or out of date: nothing is asked any more.
        if (!bot || need?.state !== "open") return;
        return this.out.slack().askOwner(platformPrincipal(this.org), { bot: bot.id, owner: bot.owner, needId: need.id, what: need.what });
      }
      case "Slack.announce": {
        // A bot is not a thread in Slack (design 028 4.5).
        if (!sessions.announced(sql, sessionId)) return;
        const { threadKey } = await this.out.slack().announce({ sessionId, parent: body.parent as string, brief: body.brief as string });
        if (threadKey === null) return;
        sessions.setSlackThread(sql, Date.now(), sessionId, threadKey, await slackSurface(sessionId, threadKey));
        this.flush();
        return;
      }
      case "SessionLog.wake": {
        // A turn for a parent: what the threads under it reported since the wake was owed (design 026 5.5).
        // Queued behind a turn under way, never steered into it. A parent Done by now is not woken (5.4).
        const parent = readSession(sql, sessionId);
        if (!parent || parent.done_at !== null) return;
        const ns = wokenBy(body as WakeOwed);
        const { text, from } = work.digest(sql, sessionId, ns);
        if (from.length === 0) return;
        const cause = from.length === 1 ? `report:${from[0]}` : "platform:report";
        // To a bot's own thread: what it was not told of its conversations goes first (design 028 4.2).
        if (transact(sql, Date.now(), (tx) => handUpAhead(tx, sessionId))) await this.handUpAhead(sessionId);
        return this.send("SessionLog.accept", { sessionId, id: body.id, kind: "turn", body: { input: text, ifBusy: "queue" }, cause, ns });
      }
      case HANDUP_CALL:
        return body.ahead === true ? this.handUpAhead(sessionId) : this.handUp(sessionId, body.now === true);
      case "Actor.began": {
        // Threads that began outside the app with no place: each one's first message, read from its log now (org/actor.ts).
        const { actor, rows } = begunOf(sql, body.owner as string);
        const said: string[] = [];
        const told: string[] = [];
        for (const b of actor ? rows : []) {
          const page = await this.out.log(b.sessionId).events({ after: cursor.encode("e", [b.epoch, b.seq - 1]), limit: 1 }, platformPrincipal(this.org));
          // Its log could not be read: with the next that begin.
          if (!page.ok) continue;
          told.push(b.sessionId);
          const text = begunText(sql, b, page.events[0]);
          if (text) said.push(text);
        }
        if (actor && said.length > 0) await this.send("SessionLog.accept", { sessionId: actor, id: body.id, kind: "turn", body: { input: begunTurn(sql, body.owner as string, said), ifBusy: "queue" }, cause: "platform:began" });
        if (actor) begunTold(sql, body.owner as string, told, Date.now());
        else for (const b of rows) sql.exec("DELETE FROM began WHERE session_id = ?", b.sessionId);
        return;
      }
      case "Slack.notify": {
        const echo = work.echo(sql, body.n as number);
        if (!echo) return;
        return this.out.slack().notify(echo);
      }
      case "Live.publish": {
        await this.out.live().publish("feed", feeds.publishFrame(sql, body as unknown as PublishOwed, true));
        return;
      }
      case "usage.created":
        return this.out.created(sessionId, body.createdAt as number);
      case "installation.indexed":
        return this.out.installationIndexed(body.installationId as string);
      // The attachments' objects (work 126): a deleted row's, or every one of a removed session.
      case "Attachments.delete":
        return this.out.attachments()?.delete(attachmentKey(this.org, sessionId, body.id as string));
      // What a published bot's owner said yes to (asks.ts). A throw is tried again; `false` is that it can no longer be given.
      case GIVE_CALL:
        return this.giveAsked(body.needId as string);
      case "Attachments.removeAll":
        return this.out.attachments()?.removeAll(attachmentPrefix(this.org, sessionId));
      default:
        throw new Error(`Org owes an unknown call: ${call}`);
    }
  }

  /**
   * One hand-up to a bot's own thread (design 028 4.2, hand-up.ts): the range fixed, its text sent under the id that
   * follows from the range, and `told` moved once the runner has taken it as a turn. While the entry waits in the
   * self's inbox the range stays outstanding, and the self's next summary owes this call again (`selfHeard`).
   */
  private async handUp(bot: string, now: boolean): Promise<void> {
    const range = this.settle((tx) => beginHandUp(tx, bot, now));
    if (!range) return;
    if (range.text === null) return this.settle((tx) => settleHandUp(tx, bot, range));
    const log = this.out.log(bot);
    const platform = platformPrincipal(this.org);
    const result = await log.accept(platform, { id: range.id, kind: "turn", body: { input: range.text, ifBusy: "queue" }, cause: HANDUP_CAUSE });
    if (!result.ok) {
      // The inbox is full: later, by the call's own retries.
      if (result.code === "inbox_full") throw new Error(result.code);
      // The log is not there or does not take it: nothing a retry changes, and nothing behind this call waits on
      // it. The range stays as it is, for the hourly pass to ask again.
      if (result.code !== "idempotency_conflict") return;
      // The log holds an entry of this id that is not a hand-up (this range's own, with other text, it answers with
      // its outcome): the id can never be taken, so the range is passed over rather than owed for ever.
      return this.settle((tx) => settleHandUp(tx, bot, range));
    }
    const outcome = result.outcome;
    if (outcome.state === "waiting") return;
    if (outcome.state === "refused" && outcome.error.code === "queue_full") {
      // The runner's queue was full, which passes: the refused entry is put away, so the same id is taken anew.
      // The dismiss is of this refusal, by the admission the log names: a call that overlaps this one sends the same
      // dismiss, not a second, and it removes no later taking of the range.
      await log.accept(platform, dismissOf(range.id, outcome.n));
      return this.settle((tx) => retryHandUp(tx, bot, range));
    }
    // Delivered. Or refused for good: the self's thread shows that turn as not run, and the feed keeps the words.
    this.settle((tx) => settleHandUp(tx, bot, range));
  }

  /** A hand-up tried ahead of another turn for the self: that turn is not held back by it, and its own call retries. */
  private async handUpAhead(bot: string): Promise<void> {
    await this.handUp(bot, false).catch(() => undefined);
  }

  /** An entry a bot asked for, which its owner said yes to (asks.ts). */
  private async giveAsked(needId: string): Promise<void> {
    const asked = toGive(this.sql, needId);
    if (!asked) return;
    return this.inTurn(asked.bot.id, async () => {
      const give = toGive(this.sql, needId);
      if (!give) return;
      const { bot, entry, not } = give;
      if (not) return this.settle((tx) => gave(tx, needId, not));
      const out = await this.out.computer(bot.machine!).putBotGrant({ bot: bot.id, owner: bot.owner, kind: entry.kind, id: entry.id, asked: true, ...(entry.tools ? { tools: entry.tools } : {}), ...(entry.rights === "write" ? { rights: entry.rights } : {}) });
      this.settle((tx) => {
        if (!("refused" in out)) grants.changed(tx, readSession(tx.sql, bot.id)!, out.changes);
        gave(tx, needId, !("refused" in out) ? null : out.refused === "tool_not_approved" || out.refused === "no_approved_tools" ? "tools" : "gone");
      });
    });
  }

  private readonly turns = new Map<string, Promise<unknown>>();

  /** One change at a time of what a bot can use and of whom it answers (bot-grants.ts): each asks the Computer in between. */
  private inTurn<T>(bot: string, change: () => Promise<T>): Promise<T> {
    const mine = (this.turns.get(bot) ?? Promise.resolve()).then(change);
    const over = mine.catch(() => undefined).then(() => {
      if (this.turns.get(bot) === over) this.turns.delete(bot);
    });
    this.turns.set(bot, over);
    return mine;
  }

  /** Send what is owed. Awaited by tests; a method leaves it to `waitUntil`. */
  drain(): Promise<void> {
    return owed.run(this.sql, (call, body) => this.send(call, body), Date.now(), this.emit);
  }

  /** Write what a call's answer means, and send what that owes. */
  private settle<T>(fn: (tx: Tx) => T): T {
    const out = transact(this.sql, Date.now(), fn);
    this.flush();
    return out;
  }

  private flush(): void {
    this.ctx.waitUntil(this.drain().catch(() => undefined));
  }

  /** Each purpose that is due. One that throws runs again in a second, and says so each time. */
  override async alarm(): Promise<void> {
    const sql = this.sql;
    await alarms.run(sql, Date.now(), {
      owed: () => this.drain(),
      // Armed once by a migration step (schema.ts): the knowledge repository the Work board held, carried over.
      board: async () => {
        const repository = await this.out.boardRepository();
        if (repository && !repositories.storedRepository(sql)) repositories.storeRepository(sql, repository);
        this.flush();
      },
      // Armed once by a migration step (schema.ts): the default access the organization's Computer held, carried over.
      accessCarry: async () => {
        sessions.carryAccessDefaults(sql, await this.out.computer(this.org).accessCarry());
      },
      // Armed once by a migration step (schema.ts): the surfaces of the sessions created before they were recorded.
      surfaceCarry: async () => {
        const { more } = await surfaces.carry(sql, (machine) => owed.add(sql, { group: "changed", key: `changed:surfaces:${machine}`, call: "Computer.changed", body: { machine } }));
        if (more) alarms.set(sql, "surfaceCarry", Date.now());
        this.flush();
      },
      // Armed by the step that made tracks threads (schema.ts): the start sessions that never ran a turn go,
      // by the ordinary delete. One that got a turn since is an ordinary thread.
      [START_PURGE]: () => {
        const now = Date.now();
        transact(sql, now, (tx) => {
          for (const s of sql.exec<SessionRec>("SELECT * FROM session WHERE role = 'start'")) {
            if (turnless(s.summary)) deleteThread(tx, s);
            else {
              sql.exec("UPDATE session SET role = NULL WHERE id = ?", s.id);
              tx.stamp("session", s.id);
            }
          }
        });
        this.flush();
      },
      // The actor did not answer in time: what was sent elsewhere goes to a new thread.
      [ROUTE_DUE]: () => {
        transact(sql, Date.now(), (tx) => routesDue(tx));
        this.flush();
      },
      // Armed when something is written in a thread, and once by the migration step for those there already (links.ts).
      [LINKS_DUE]: async () => {
        await readLinks(sql, (id, query) => this.out.log(id).events(query, platformPrincipal(this.org)));
        this.flush();
      },
      [SCHEDULE_DUE]: () => {
        runSchedules(sql, Date.now(), (schedule, error) => this.emit("org.schedule_failed", { schedule, error: errorText(error) }, "error"));
        this.flush();
      },
      // Armed once by a migration step: the threads the removed limit on unattended turns held go on (unattended.ts).
      [HELD_DUE]: () => this.settle(releaseHeld),
      // Armed once by a migration step: bots that were shared before a bot was private or published (bot-state.ts).
      [PRIVATE_DUE]: () => this.settle(privateBots),
      age: () => {
        work.age(sql, Date.now());
        // One an Undo of its Done brought back as held is let go here.
        transact(sql, Date.now(), releaseHeld);
        transact(sql, Date.now(), checkIn);
        // A bot from before it had conversations, or one `becomeBot` did not reach, is made whole here (design 028 4.5).
        transact(sql, Date.now(), (tx) => convertBots(tx, (s) => void runMutation(tx, platformPrincipal(this.org), "thread.bot", { sid: s.id, bot: false })));
        transact(sql, Date.now(), owedAgain);
        alarms.set(sql, "age", Date.now() + AGE_EVERY_MS);
        this.flush();
      },
      // Armed by the attachment writes for the next row that falls due (org/attachments.ts); re-arms itself.
      [attachments.SWEEP_PURPOSE]: () => {
        attachments.sweep(sql, Date.now());
        this.flush();
      },
    }, (purpose, error) => this.emit("org.alarm_failed", { purpose, error: errorText(error) }, "error"));
  }

  /** Who called, recorded (sessions.ts `seen`) before what they asked. */
  private seen(p: Principal): void {
    sessions.seen(this.sql, p);
  }

  // ------------------------------------------------------------------ the directory

  async createSession(p: Principal, body: CreateSession): Promise<Reply<{ session: SessionRow; place: null; duplicate: boolean; acts: boolean }>> {
    this.seen(p);
    body = { ...body, ...(body.access !== undefined ? { access: await memberIds(body.access) } : {}) };
    const { person: _person, trace: _trace, analyticsUserId, ...hashed } = body;
    const hash = await hashOf(hashed);
    // The id first: the surfaces' ids are derived from it, before the transaction (design 022 3.1).
    const id = body.id ?? mintId("cs");
    const rows = await surfaces.newSurfaces(id, p, body.slackThread);
    const out = sessions.createSession(this.sql, Date.now(), p, { ...body, id }, hash, this.org, rows);
    if (out.ok && !out.duplicate) this.reportSessionCreated(p, out.session.id, analyticsUserId, body.input !== undefined);
    this.flush();
    return out;
  }

  /** `session.created`, and `slack.first_message` for the org's first Slack thread. Never throws. */
  private reportSessionCreated(p: Principal, sessionId: string, analyticsUserId: string | undefined, hasInput: boolean): void {
    let fact;
    try {
      fact = sessionCreatedFact(this.sql, p, sessionId, { analyticsUserId, hasInput });
    } catch {
      return;
    }
    if (!fact) return;
    const ready = fact;
    const orgId = this.ctx.id.name ?? p.org;
    const send = (event: string, properties: Record<string, string | number | boolean>) =>
      this.ctx.waitUntil(capturePostHog(this.env, { event, distinctId: ready.distinctId, orgId, person: ready.person, properties }));
    send("session.created", ready.properties);
    if (ready.firstSlack) {
      send("slack.first_message", {
        session_id: sessionId,
        ...(ready.workspace ? { workspace: ready.workspace } : {}),
        is_first_session_for_user: ready.properties.is_first_session_for_user === true,
      });
    }
  }

  /** `session.shared` when access actually changed. */
  private reportShare(p: Principal, sessionId: string, mode: string, peopleCount: number): void {
    const fact = shareFact(p, sessionId, mode, peopleCount);
    const orgId = this.ctx.id.name ?? p.org;
    this.ctx.waitUntil(capturePostHog(this.env, { event: "session.shared", distinctId: fact.distinctId, orgId, person: fact.person, properties: fact.properties }));
  }

  async getSession(p: Principal, id: string): Promise<Reply<{ session: SessionRow }>> {
    this.seen(p);
    return sessions.getSession(this.sql, p, id);
  }

  async patchSession(p: Principal, id: string, patch: SessionPatch): Promise<Reply<{ session: SessionRow }>> {
    this.seen(p);
    const beforeWriters = patch.access !== undefined ? readSession(this.sql, id)?.writers : undefined;
    if (patch.access !== undefined) patch = { ...patch, access: await memberIds(patch.access) };
    const out = sessions.patchSession(this.sql, Date.now(), p, id, patch);
    if (out.ok && beforeWriters !== undefined && readSession(this.sql, id)?.writers !== beforeWriters && patch.access) {
      const people = patch.access.mode === "people" ? (patch.access.people?.length ?? 0) : 0;
      this.reportShare(p, id, patch.access.mode, people);
    }
    this.flush();
    return out;
  }

  /**
   * Reads the raw storage, not `this.sql`: that would migrate, and an export writes nothing. An Org
   * nobody has used answers with no tables. Of the kit's own `_` tables only `_migrations` goes: the
   * rehearsal's `migrate` reads its count, and makes the others itself; owed calls, dead calls and
   * idempotency results stay here. Rows are counted as they are read, and past `limit` characters of
   * JSON the export stops with `too_large` rather than hold a store this object cannot answer with.
   */
  async exportStore(limit = EXPORT_MAX_CHARS): Promise<OrgExport | OrgExportTooLarge> {
    const raw = this.ctx.storage.sql;
    const made = raw
      .exec<{ type: string; name: string; tbl_name: string; sql: string }>("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid")
      .toArray()
      .filter((m) => exported(m.tbl_name) && exported(m.name));
    const tables: OrgExport["tables"] = {};
    let chars = made.reduce((n, m) => n + m.sql.length, 0);
    for (const { type, name } of made) {
      if (type !== "table") continue;
      const rows: Record<string, unknown>[] = [];
      for (const row of raw.exec<Record<string, SqlStorageValue>>(`SELECT * FROM "${name.replaceAll('"', '""')}"`)) {
        chars += JSON.stringify(row).length;
        if (chars > limit) return { error: "too_large", limit, table: name };
        rows.push(row);
      }
      tables[name] = rows;
    }
    return { schema: made.map((m) => m.sql), tables };
  }

  async listSessions(p: Principal, q: ListQuery): Promise<Reply<SessionPage>> {
    this.seen(p);
    return sessions.listSessions(this.sql, p, q);
  }

  async settings(p: Principal): Promise<OrgSettings> {
    this.seen(p);
    return sessions.settings(this.sql);
  }

  async setSettings(p: Principal, patch: OrgSettingsPatch): Promise<Reply<{ settings: OrgSettings }>> {
    this.seen(p);
    const out = sessions.setSettings(this.sql, p, patch);
    // A change to `ci.enabled` owes `Computer.changed` (org/ci-settings.ts).
    this.flush();
    return out;
  }

  async ciSettings(): Promise<OrgCiSettings> {
    return ciSettings(this.sql);
  }

  async machines(): Promise<OrgMachine[]> {
    return machines(this.sql, this.org);
  }

  /** Operators only (edge `/internal/...`): the per-organization flag for extra machines, off by default. */
  async setMachinesAllowed(allowed: boolean): Promise<OrgMachinesSettings> {
    return setMachinesAllowed(this.sql, allowed);
  }

  /** The Slack actor only: `!access default open|owner`. Admins only (`admin_required`). */
  async setSlackAccessDefault(p: Principal, value: SlackAccessDefault): Promise<Reply<{ value: SlackAccessDefault }>> {
    this.seen(p);
    return sessions.setSlackAccessDefault(this.sql, p, value);
  }

  // ------------------------------------------------------------------ the feed and the work part

  async feed(p: Principal, q: { after?: string; kinds?: string[]; legacy?: boolean }): Promise<FeedFrame | { reset: true; cursor: null }> {
    this.seen(p);
    return feeds.feed(this.sql, Date.now(), p, q);
  }

  async mutate(p: Principal, m: MutateRequest): Promise<MutateReply> {
    this.seen(p);
    const hash = await hashOf({ name: m.name, args: m.args });
    const out = feeds.mutate(this.sql, Date.now(), p, m, hash);
    if (m.name === "thread.writers" && !("error" in out)) {
      const args = m.args as { sid?: unknown; writers?: unknown };
      const writers = args.writers;
      const sid = typeof args.sid === "string" ? args.sid : "";
      if (sid) {
        const people = Array.isArray(writers) ? writers.filter((by) => typeof by === "string" && by.startsWith("user:")).length : 0;
        this.reportShare(p, sid, writers === "members" ? "org" : "people", people);
      }
    }
    this.flush();
    return out;
  }

  async threads(p: Principal, q: { earlier?: boolean; done?: boolean; trackId?: string; before?: string; limit?: number; legacy?: boolean }): Promise<{ rows: Row[]; next: string | null }> {
    this.seen(p);
    return work.threads(this.sql, p, q);
  }

  async thread(p: Principal, sessionId: string, legacy?: boolean): Promise<{ rows: Row[] } | null> {
    this.seen(p);
    return work.thread(this.sql, p, sessionId, legacy);
  }

  async search(p: Principal, q: { q: string; limit?: number; legacy?: boolean }): Promise<{ rows: Row[] }> {
    this.seen(p);
    return work.search(this.sql, p, q);
  }

  async result(p: Principal, id: string): Promise<ResultRow | null> {
    this.seen(p);
    return work.result(this.sql, p, id);
  }

  async askStart(p: Principal, sessionId: string, kind: GrantKind): Promise<Reply<AskStart>> {
    this.seen(p);
    return askStart(this.sql, p, sessionId, kind);
  }

  async mergeStart(p: Principal, id: string, m: Pick<MutateRequest, "name" | "args" | "idem">): Promise<Reply<{ result: ResultRow; replay: MutateReply | null }>> {
    this.seen(p);
    const replay = m.idem === undefined ? null : feeds.replayOf(this.sql, p, m.idem, await hashOf({ name: m.name, args: m.args }));
    return work.mergeStart(this.sql, p, id, replay);
  }

  async mergeIntent(p: Principal, id: string, intent: { head: string } | "revert" | null): Promise<Reply<object>> {
    this.seen(p);
    const out = work.mergeIntent(this.sql, Date.now(), p, id, intent);
    this.flush();
    return out;
  }

  async overview(p: Principal): Promise<Overview> {
    this.seen(p);
    return work.overview(this.sql, p);
  }

  async start(p: Principal, sessionId: string): Promise<Start | null> {
    this.seen(p);
    const start = work.start(this.sql, p, sessionId, Date.now());
    if (!start || start.bot || !("conversation" in start)) return start;
    const from = work.earlierFrom(this.sql, sessionId);
    if (!from) return start;
    // Design 028 5.3: what the bot said and was told as a thread, before it was one. A read that fails leaves it out.
    try {
      const page = await this.out.log(from.bot).events({ before: from.seq + 1, types: ["message.received", "turn.completed"], limit: work.EARLIER_MESSAGES * 2 }, platformPrincipal(this.org));
      if (!page.ok || !("events" in page)) return start;
      const earlier: Quoted[] = [];
      for (const e of page.events) {
        const data = e.data && typeof e.data === "object" ? (e.data as Record<string, unknown>) : {};
        const mine = e.type === "turn.completed";
        const text = mine ? (data.silent === true ? null : data.text) : data.input;
        if (typeof text !== "string" || !text.trim()) continue;
        const actor = e.actor && typeof e.actor === "object" ? (e.actor as { name?: unknown; via?: unknown }) : null;
        // What people said to it: not what an agent or the platform sent it, which are no one's words to quote.
        if (!mine && (!actor || actor.via === "agent" || actor.via === "system")) continue;
        earlier.push({ at: e.createdAt, who: mine ? null : typeof actor?.name === "string" ? actor.name : null, text });
      }
      return earlier.length ? { ...start, earlier: earlier.slice(-work.EARLIER_MESSAGES) } : start;
    } catch {
      return start;
    }
  }

  async page(p: Principal, sessionId: string): Promise<Page | null> {
    this.seen(p);
    return pageOf(this.sql, p, sessionId);
  }

  async links(p: Principal, sessionId: string): Promise<ThreadLinks | null> {
    this.seen(p);
    return linksOf(this.sql, p, sessionId);
  }

  async trackAgent(p: Principal): Promise<string | null> {
    this.seen(p);
    return work.trackAgent(this.sql, p);
  }

  async doc(p: Principal, id: string): Promise<Row | null> {
    this.seen(p);
    return work.doc(this.sql, p, id);
  }

  async docRevisions(p: Principal, id: string, rev?: number): Promise<DocRev[]> {
    this.seen(p);
    return work.docRevisions(this.sql, p, id, rev);
  }

  async review(p: Principal, resultId: string): Promise<ReviewRow | null> {
    this.seen(p);
    return work.review(this.sql, p, resultId);
  }

  async listSchedules(p: Principal, q: SchedulesQuery): ReturnType<OrgRpc["listSchedules"]> {
    this.seen(p);
    return reads.listSchedules(this.sql, p, q);
  }

  async getSchedule(p: Principal, sessionId: string, id: string): ReturnType<OrgRpc["getSchedule"]> {
    this.seen(p);
    return reads.getSchedule(this.sql, p, sessionId, id);
  }

  async listRuns(p: Principal, sessionId: string, id: string, q: RunsQuery): ReturnType<OrgRpc["listRuns"]> {
    this.seen(p);
    return reads.listRuns(this.sql, p, sessionId, id, q);
  }

  async getRun(p: Principal, sessionId: string, id: string, runId: string): ReturnType<OrgRpc["getRun"]> {
    this.seen(p);
    return reads.getRun(this.sql, p, sessionId, id, runId);
  }

  async listBots(p: Principal, q: bots.BotsQuery): ReturnType<OrgRpc["listBots"]> {
    this.seen(p);
    return bots.listBots(this.sql, p, q);
  }

  async getBot(p: Principal, id: string): ReturnType<OrgRpc["getBot"]> {
    this.seen(p);
    return bots.getBot(this.sql, p, id);
  }

  async listConversations(p: Principal, bot: string, q: bots.PageQuery): ReturnType<OrgRpc["listConversations"]> {
    this.seen(p);
    return bots.listConversations(this.sql, p, bot, q);
  }

  async getConversation(p: Principal, bot: string, key: string): ReturnType<OrgRpc["getConversation"]> {
    this.seen(p);
    return bots.getConversation(this.sql, p, bot, key);
  }

  async botEvents(p: Principal, bot: string, q: BotEventsQuery): ReturnType<OrgRpc["botEvents"]> {
    this.seen(p);
    return bots.readFeed(this.sql, p, bot, q);
  }

  async botNeeds(p: Principal, bot: string, conversation?: string): ReturnType<OrgRpc["botNeeds"]> {
    this.seen(p);
    return bots.listNeeds(this.sql, p, bot, conversation);
  }

  async botDoc(p: Principal, bot: string): ReturnType<OrgRpc["botDoc"]> {
    this.seen(p);
    return bots.getDoc(this.sql, p, bot);
  }

  async botUses(p: Principal, bot: string, q: Parameters<OrgRpc["botUses"]>[2]): ReturnType<OrgRpc["botUses"]> {
    this.seen(p);
    return bots.listUses(this.sql, p, bot, q);
  }

  async botForOwnApp(p: Principal, bot: string, at: Parameters<OrgRpc["botForOwnApp"]>[2], act: Parameters<OrgRpc["botForOwnApp"]>[3]): ReturnType<OrgRpc["botForOwnApp"]> {
    this.seen(p);
    return bots.forOwnApp(this.sql, p, bot, at, act);
  }

  async botActsAsAnother(bot: string): Promise<void> {
    this.settle((tx) => tx.owe({ group: `bot-acts:${bot}`, key: `bot-acts:${bot}`, call: "Computer.gitHubIdentityChanged", body: { sessionId: bot } }));
  }

  async takeFromSlack(p: Principal, m: Parameters<OrgRpc["takeFromSlack"]>[1]): ReturnType<OrgRpc["takeFromSlack"]> {
    this.seen(p);
    const { trace: _trace, ...said } = m;
    const hash = await hashOf({ by: p.subject, ...said });
    const taken = bots.takeFromSlack(this.sql, Date.now(), p, m, hash);
    this.flush();
    return taken;
  }

  async botGrants(p: Principal, id: string): ReturnType<OrgRpc["botGrants"]> {
    this.seen(p);
    // Its `rev` is of before the list is read: a change made in between makes a write from this list late, never early.
    const bot = bots.grantable(this.sql, p, id, false);
    return "ok" in bot ? bot : { ok: true, ...grants.grantsView(bot, await this.out.computer(bot.machine!).botGrants(bot.id)) };
  }

  async writeGrant(p: Principal, w: GrantWrite, edge: Parameters<OrgRpc["writeGrant"]>[2]): ReturnType<OrgRpc["writeGrant"]> {
    this.seen(p);
    // Kept with the answer for a repeat to be told from another write, so not a digest that a value can be guessed against.
    const secret = w.op === "put" ? w.secret : undefined;
    const hash = await hashOf(secret ? { ...w, secret: { ...secret, value: await macOf(secret.value, this.env.BLUE_CHANNEL_ENCRYPTION_KEY, "bot-secret-write") } } : w);
    return this.inTurn(w.bot, async () => {
      const bot = bots.grantable(this.sql, p, w.bot, w.op === "put");
      if ("ok" in bot) return bot;
      const before = grants.beforeWrite(this.sql, p, bot, w, edge.idem, hash);
      if (before) return before;
      const computer = this.out.computer(bot.machine!);
      const entry = { bot: bot.id, owner: bot.owner, kind: w.kind, id: w.id, via: p.via };
      const out = w.op === "put" ? await computer.putBotGrant({ ...entry, ...(w.secret ? { secret: w.secret } : {}), ...(w.tools ? { tools: w.tools } : {}), ...(w.rights ? { rights: w.rights } : {}) }) : await computer.removeBotGrant(entry);
      return this.settle((tx) => grants.afterWrite(tx, p, w, out, edge.idem, hash));
    });
  }

  async botCard(p: Principal, id: string): ReturnType<OrgRpc["botCard"]> {
    this.seen(p);
    const bot = bots.carded(this.sql, p, id);
    return "ok" in bot ? bot : { ok: true, card: (await this.cards(p, [bot]))[0]! };
  }

  async listBotCards(p: Principal, q: bots.PageQuery): ReturnType<OrgRpc["listBotCards"]> {
    this.seen(p);
    const page = bots.listCarded(this.sql, p, q);
    return "ok" in page ? page : { ok: true, cards: await this.cards(p, page.rows), nextCursor: page.nextCursor };
  }

  /** Those of these bots that are in Slack. A card says it and does not hang on it: when Slack's object cannot be asked, none is. */
  private async inSlack(p: Principal, ids: string[]): ReturnType<SlackRpc["botsInSlack"]> {
    try {
      return await this.out.slack().botsInSlack(p, ids);
    } catch (error) {
      console.error(JSON.stringify({ level: "error", event: "org.cards_slack_failed", bots: ids.length, message: error instanceof Error ? error.message : String(error) }));
      return {};
    }
  }

  /** The cards of these bots, which the caller may read. */
  private async cards(p: Principal, list: SessionRec[]): Promise<BotCard[]> {
    if (list.length === 0) return [];
    const on = Map.groupBy(list, (b) => b.machine!);
    const [slack, ...grants] = await Promise.all([this.inSlack(p, list.map((b) => b.id)), ...[...on].map(([machine, those]) => this.out.computer(machine).grantsOfBots(those.map((b) => b.id)))]);
    const canUse = Object.assign({}, ...grants) as (typeof grants)[number];
    return list.map((b) => bots.cardView(this.sql, b, canUse[b.id]!, slack[b.id] ?? null));
  }

  async writeBot(p: Principal, asked: BotWrite, edge: Parameters<OrgRpc["writeBot"]>[2]): ReturnType<OrgRpc["writeBot"]> {
    this.seen(p);
    if (asked.op === "publish") return this.publishBot(p, { ...asked, audience: await memberIds(asked.audience) }, edge, asked.audience);
    if (asked.op === "delete") return this.deleteBot(p, asked, edge);
    if (asked.op !== "update" || asked.patch.audience === undefined) return this.wroteBot(p, asked, edge);
    const w = { ...asked, patch: { ...asked.patch, audience: await memberIds(asked.patch.audience) } };
    return this.inTurn(w.bot, async () => {
      const bot = bots.grantable(this.sql, p, w.bot, true);
      // Whoever may not change it is told so by the write.
      if ("ok" in bot) return this.wroteBot(p, w, edge);
      const stranger = await this.stranger(grants.letIn(w.patch.audience, bot.owner, audienceOfBot(bot)), asked.patch.audience);
      if (stranger) return stranger;
      const list = w.patch.audience === "org" ? await this.out.computer(bot.machine!).botGrants(bot.id) : [];
      return this.wroteBot(p, w, edge, list.some((g) => g.kind === "connection"));
    });
  }

  /** Why these people, of the audience `sent`, cannot be let in, when one is no member; null when all may be. */
  private async stranger(people: string[], sent: unknown): Promise<Refusal | null> {
    if (people.length === 0) return null;
    try {
      const members = await this.out.members(people);
      if (!members && !this.membersUnchecked) {
        this.membersUnchecked = true;
        this.emit("org.members_unchecked", {}, "warn");
      }
      const none = members && people.find((m) => !members.includes(m));
      if (!none) return null;
      // Named as it was sent, which may be by the dashboard's id for them.
      const { people: as } = sent as { people: string[] };
      return grants.noMember(as[(await memberIds({ people: as })).people.indexOf(none)] ?? none);
    } catch (error) {
      this.emit("org.members_unread", { error: errorText(error) }, "warn");
      return { ok: false, code: "unavailable", status: 503, message: "Who is a member could not be checked. Try again.", retryAfterMs: 5_000 };
    }
  }

  private async deleteBot(p: Principal, w: Extract<bots.OneWrite, { op: "delete" }>, edge: Parameters<OrgRpc["writeBot"]>[2]): ReturnType<OrgRpc["writeBot"]> {
    const from = bots.unopened(this.sql, p, w.bot)?.published_from;
    if (!from) return this.wroteBot(p, w, edge);
    // After the publish that may be making it: as that takes its turns, the bot it is of first.
    return this.inTurn(from, () => this.inTurn(w.bot, async () => {
      const before = bots.answered(this.sql, p, w, edge.idem, await hashOf(w));
      if (before) return before;
      if (bots.unopened(this.sql, p, w.bot)) await this.takeAll(w.bot);
      return this.wroteBot(p, w, edge);
    }));
  }

  /** All that a bot which is to go was given, out of its stores. */
  private async takeAll(bot: string): Promise<void> {
    const computer = this.out.computer(this.org);
    for (const { kind, id } of await computer.botGrants(bot)) await computer.removeBotGrant({ bot, kind, id });
  }

  /** What is asked for is checked; then the published bot is made closed, given its entries one by one, and opened (publish.ts). */
  private async publishBot(p: Principal, w: publishing.Publish, edge: Parameters<OrgRpc["writeBot"]>[2], sent: unknown): ReturnType<OrgRpc["writeBot"]> {
    const [hash, content] = [await hashOf(w), await hashOf(publishing.contentOf(w))];
    return this.inTurn(w.bot, async () => {
      const before = () => publishing.beforePublish(this.sql, p, w, edge.idem, hash, content);
      const asked = before();
      if ("ok" in asked) return asked;
      const computer = this.out.computer(this.org);
      const refusedEntry = w.grants.length === 0 ? null : await computer.givableToBot({ owner: asked.source.owner, grants: w.grants });
      const wrong = refusedEntry ? publishing.notGiven(refusedEntry) : await this.stranger(grants.letIn(asked.audience, asked.source.owner, null), sent);
      // `bot`: the one an earlier try left, which is still there to finish or to delete.
      if (wrong) return { ...wrong, ...(asked.closed ? { bot: asked.closed.id } : {}) };
      // Again, for what changed while the others were asked.
      const going = before();
      if ("ok" in going) return going;
      const id = going.closed?.id ?? mintId("cs");
      const rows = going.closed ? [] : await surfaces.newSurfaces(id, p, undefined);
      return this.inTurn(id, async () => {
        const refused = this.settle((tx) => tx.attempt(() => publishing.makeClosed(tx, p, w, going, { id, machine: this.org, surfaces: rows, ...(edge.person ? { person: edge.person } : {}) }) ?? { ok: true as const }));
        if (!refused.ok) return refused;
        if (!going.closed) this.reportSessionCreated(p, id, edge.analyticsUserId, false);

        // A refusal from here on leaves the bot closed, and says which it is; or takes it away, when nobody could finish it.
        const left = async (r: Refusal): Promise<Refusal> => {
          const gone = publishing.sourceGone(this.sql, w);
          if (!gone) return { ...r, bot: id };
          await this.takeAll(id);
          this.settle((tx) => bots.removeUnopened(tx, readSession(tx.sql, id)!));
          return gone;
        };
        const changed = (out: GrantsAfter) => {
          this.settle((tx) => grants.changed(tx, readSession(tx.sql, id)!, out.changes));
          return out.grants;
        };
        let list = going.closed ? await computer.botGrants(id) : [];
        for (const { kind, id: entry } of publishing.leftOver(list, w.grants)) list = changed(await computer.removeBotGrant({ bot: id, kind, id: entry }));
        for (const g of w.grants) {
          const out = await computer.putBotGrant({ bot: id, owner: going.source.owner, ...g });
          if ("refused" in out) return left(publishing.notGiven({ ...g, refused: out.refused }));
          list = changed(out);
        }
        const opened = publishing.notAll(list, w.grants) ?? this.settle((tx) => publishing.openPublished(tx, p, w, id, edge.idem, hash));
        return opened.ok ? opened : left(opened);
      });
    });
  }

  private async wroteBot(p: Principal, w: bots.OneWrite, edge: Parameters<OrgRpc["writeBot"]>[2], connected = false): ReturnType<OrgRpc["writeBot"]> {
    const hash = await hashOf(w);
    const id = mintId("cs");
    const out = bots.write(this.sql, Date.now(), p, w, edge.idem, hash, {
      id,
      machine: this.org,
      connected,
      surfaces: w.op === "create" ? await surfaces.newSurfaces(id, p, undefined) : [],
      ...(edge.person ? { person: edge.person } : {}),
      ...(edge.trace ? { trace: edge.trace } : {}),
    });
    if (out.ok && !out.replayed && w.op === "create") this.reportSessionCreated(p, id, edge.analyticsUserId, false);
    this.flush();
    return out;
  }

  async memberLeft(member: string): Promise<void> {
    this.settle((tx) => ownerGone(tx, member));
  }

  // ------------------------------------------------------------------ the occurrence stream

  async occurrences(p: Principal, q: { after?: string; limit?: number }): Promise<{ entries: Occurrence[]; to: string } | { reset: true; cursor: null }> {
    if (p.kind !== "platform") this.seen(p);
    return feeds.occurrences(this.sql, p, q);
  }

  // ------------------------------------------------------------------ arrows in

  async acceptSummary(pub: SummaryPub): Promise<{ accepted: boolean; revision: number }> {
    const out = feeds.acceptSummary(this.sql, Date.now(), pub);
    this.flush();
    return out;
  }

  async acceptMachine(pub: MachinePub): Promise<{ accepted: boolean }> {
    const out = work.acceptMachine(this.sql, Date.now(), pub);
    this.flush();
    return out;
  }

  async acceptPull(pub: PullPub): Promise<void> {
    work.acceptPull(this.sql, Date.now(), pub);
    this.flush();
    // Anyone's agent names any URL, so a published bot's thread hears only of a repository the bot may read (design 031 3.2).
    // After the people's threads, which wait for no computer; one that cannot be asked is told nothing.
    const [owner, repo] = pub.url.split("/").slice(3);
    const may = new Set<string>();
    for (const id of work.pullOnBots(this.sql, pub.url)) {
      try {
        const reach = await this.reachOf(id, `${owner}/${repo}`, "read");
        if (typeof reach === "object" && "repositoryId" in reach) may.add(id);
      } catch (error) {
        console.error(JSON.stringify({ level: "error", event: "org.pull_reach_failed", session: id, message: error instanceof Error ? error.message : String(error) }));
      }
    }
    if (may.size === 0) return;
    work.acceptPull(this.sql, Date.now(), pub, may);
    this.flush();
  }

  async access(sessionId: string): Promise<Access | null> {
    return sessions.access(this.sql, sessionId);
  }

  async closedTo(bot: string, member: string | null): ReturnType<OrgRpc["closedTo"]> {
    return closedTo(this.sql, bot, member);
  }

  async subjectOf(sessionId: string): Promise<Subject> {
    return subjectOf(this.sql, sessionId);
  }

  async ownerOfBot(sessionId: string): Promise<string | null> {
    return ownerOfBot(this.sql, sessionId);
  }

  async reachOf(sessionId: string, fullName: string, rights: RepositoryRights): ReturnType<OrgRpc["reachOf"]> {
    const subject = subjectOf(this.sql, sessionId);
    if (subject.kind === "owner") return "org";
    if (subject.kind === "none") {
      const s = readSession(this.sql, sessionId);
      return { none: (s && closedOf(this.sql, s)) ?? "not_given" };
    }
    const given = await this.out.computer(readSession(this.sql, subject.bot)!.machine!).repositoryForBot(subject.bot, fullName, rights);
    return given ?? { none: "not_given" };
  }

  async dead(): Promise<Dead[]> {
    return owed.dead(this.sql);
  }

  async forHost(machine: string): ReturnType<OrgRpc["forHost"]> {
    return sessions.forHost(this.sql, machine);
  }

  async addSurface(sessionId: string, surface: SurfaceSpec): Promise<void> {
    sessions.addSurface(this.sql, Date.now(), sessionId, surface);
    this.flush();
  }

  async recordUses(sessionId: string, uses: UsedEntry[]): Promise<void> {
    recordUses(this.sql, Date.now(), sessionId, uses);
  }

  async isAdmin(member: string): Promise<boolean> {
    return sessions.adminsOf(this.sql).includes(member);
  }

  // ------------------------------------------------------------------ the knowledge repository (org/repository.ts)

  async repository(p: Principal): Promise<Repository | null> {
    this.seen(p);
    return repositories.shown(repositories.storedRepository(this.sql));
  }

  async setRepository(p: Principal, body: RepositoryChoice): Promise<Reply<{ repository: Repository }>> {
    this.seen(p);
    if (p.kind !== "member" && p.kind !== "key") return { ok: false, code: "forbidden", status: 403 };
    const account = this.out.account();
    if (!account) return { ok: false, code: "unavailable", status: 503, message: "GitHub is not configured." };
    const checked = await repositories.checkChoice(account, this.out.fetch, body);
    if (!checked.ok) return checked;
    repositories.storeRepository(this.sql, checked.repository);
    this.flush();
    return { ok: true, repository: repositories.shown(checked.repository)! };
  }

  /** What the organization's GitHub installations grant, for the picker. */
  async repositories(p: Principal, q: RepositoriesQuery): Promise<Reply<{ installations: GrantingInstallation[] }>> {
    this.seen(p);
    const account = this.out.account();
    if (!account) return { ok: false, code: "unavailable", status: 503, message: "GitHub is not configured.", retryAfterMs: 5_000 };
    return repositories.listGranted(account, this.out.fetch, q);
  }

  async linkPerson(from: string, to: string): Promise<void> {
    work.linkPerson(this.sql, Date.now(), from, to);
    this.flush();
  }

  // ------------------------------------------------------------------ attachments (work 126, org/attachments.ts)

  async attachmentCreate(p: Principal, sessionId: string, id: string, spec: AttachmentSpec): Promise<Reply<{ attachment: Attachment; created: boolean }>> {
    this.seen(p);
    const out = attachments.create(this.sql, Date.now(), p, sessionId, id, spec);
    this.flush();
    return out;
  }

  async attachmentReady(p: Principal, id: string, etag: string): Promise<Reply<{ attachment: Attachment }>> {
    this.seen(p);
    return attachments.ready(this.sql, Date.now(), p, id, etag);
  }

  async attachmentFail(p: Principal, sessionId: string, id: string, failure: AttachmentFailure): Promise<Reply<{ attachment: Attachment }>> {
    this.seen(p);
    const out = attachments.fail(this.sql, Date.now(), p, sessionId, id, failure);
    this.flush();
    return out;
  }

  async attachmentRead(p: Principal, sessionId: string, id: string): Promise<Reply<{ attachment: Attachment }>> {
    this.seen(p);
    return attachments.read(this.sql, p, sessionId, id);
  }

  async attachmentList(p: Principal, sessionId: string): Promise<Reply<{ attachments: Attachment[] }>> {
    this.seen(p);
    return attachments.list(this.sql, p, sessionId);
  }

  async attachmentDelete(p: Principal, sessionId: string, id: string): Promise<Reply<Record<never, never>>> {
    this.seen(p);
    const out = attachments.remove(this.sql, Date.now(), p, sessionId, id);
    this.flush();
    return out;
  }

  async attachmentReserve(p: Principal, sessionId: string, turnId: string, messageId: string | null, ids: string[]): Promise<Reply<{ attachments: AttachmentMeta[] }>> {
    this.seen(p);
    return attachments.reserve(this.sql, Date.now(), p, sessionId, turnId, messageId, ids);
  }
}
