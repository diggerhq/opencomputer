// Org (tracks and threads, spec 17.3 and 36.1): one per organization, binding `ORGS`, named by the
// organization's id. The logic is in this directory's modules, pure functions over `Sql`; this
// class adds the storage, the alarm and the calls out.

import { DurableObject } from "cloudflare:workers";

import { alarms } from "../../durable/alarms.js";
import { computerOf, liveOf, logOf, slackOf, type ActorEnv } from "../addresses.js";
import { emitter } from "../../telemetry/log-emitter.js";
import type { TelemetryEnv } from "../../telemetry/gateway.js";
import { hashOf } from "../../encoding/canonical-json.js";
import { migrate } from "../../durable/migrations.js";
import { owed, type Dead } from "../../durable/outbox.js";
import { platformPrincipal, type Access, type Principal } from "../../auth/principal.js";
import { sqlOf, type Sql } from "../../durable/sql.js";
import { unavailable } from "../../durable/unavailable.js";
import { type ComputerRpc, type StartSpec } from "../computer/contract.js";
import { type Attachment, type AttachmentFailure, type AttachmentMeta, type AttachmentSpec, type CreateSession, type DocRev, type FeedFrame, type GrantingInstallation, type RepositoriesQuery, type Repository, type RepositoryChoice, type ListQuery, type MachinePub, type MutateReply, type MutateRequest, type AreaRead, type AreaReadReply, type OverviewQuery, type TellReply, type TellRequest, type Occurrence, type OrgRpc, type OrgCiSettings, type OrgSettings, type OrgSettingsPatch, type Overview, type PlaceRow, type PullPub, type ResultRow, type ReviewRow, type Row, type SessionPage, type SessionPatch, type SessionRow, type SlackAccessDefault, type SummaryPub } from "./contract.js";
import { type LiveRpc } from "../live/contract.js";
import { type Reply } from "../../durable/rpc-reply.js";
import { type SessionLogRpc, type TurnAuthor } from "../session-log/contract.js";
import { type SlackRpc } from "../slack/contract.js";
import { computerSessionId } from "../../host-protocol/session-key.js";
import { memberId } from "../../ids/session-ids.js";
import * as feeds from "./feed.js";
import * as repositories from "./repository.js";
import type { Fetch, StoredRepository, TokenMinter } from "./repository.js";
import { normaliseFolded, STEPS } from "./schema.js";
import * as sessions from "./sessions.js";
import { ciSettings } from "./ci-settings.js";
import { accessOf } from "./access.js";
import { sessionCreatedFact, shareFact, type ShareFact } from "./session-analytics.js";
import { reportOf } from "./mutations/run.js";
import { capturePostHog } from "../../telemetry/posthog.js";
import * as attachments from "./attachments.js";
import { attachmentKey, attachmentPrefix, attachmentsOf, type Attachments, type AttachmentsEnv } from "../../attachments/store.js";
import { readSession } from "./records.js";
import { sessionIs, trackItRuns } from "./session-is.js";
import type { PublishOwed } from "./tx.js";
import * as work from "./work.js";
import { areaDigest } from "./area-digest.js";
import { FOLLOW } from "./area-wake.js";
import { follow } from "./follow.js";
import * as reads from "./area-reads.js";
import { saidOf } from "./mutations/work-items.js";
import { tell, type SaidFacts } from "./tell.js";
import { crockfordId } from "../../ids/crockford.js";
import { base64url } from "../../encoding/base64url.js";
import { areasCarry } from "./areas-carry.js";
import { AREAS_CARRY } from "./schema-step6.js";

export type OrgEnv = ActorEnv & TelemetryEnv & AttachmentsEnv & {
  SERVERLESS_AGENTS_DB?: D1Database;
  /** The edge's AccountDurableObject, addressed by the organization's id: GitHub tokens. */
  ACCOUNTS?: DurableObjectNamespace;
  /** The retired Work board's object: the knowledge repository it held, read once (org/work-index.ts). */
  WORK_INDEX?: DurableObjectNamespace;
};

/** `access.people` with WorkOS user ids (the dashboard's) as member ids; Org checks the rest. */
async function memberIds(access: unknown): Promise<CreateSession["access"]> {
  const a = access as CreateSession["access"];
  if (!a || typeof a !== "object" || !Array.isArray(a.people)) return a;
  return { ...a, people: await Promise.all(a.people.map((e) => (typeof e === "string" && /^user_[0-9A-Za-z]{1,64}$/.test(e) ? memberId(e) : e))) };
}

/** Every call Org makes out. A test replaces members of it. */
export interface OrgOut {
  computer(machine: string): Pick<ComputerRpc, "start" | "stop" | "setAccess" | "changed" | "accessCarry">;
  log(sessionId: string): Pick<SessionLogRpc, "setAccess" | "accept" | "destroy">;
  slack(): Pick<SlackRpc, "announce" | "notify">;
  live(): Pick<LiveRpc, "publish">;
  /** The usage row of a created session (D1 `session_creations`). */
  created(sessionId: string, createdAt: number): Promise<void>;
  /**
   * D1 `github_installation_orgs`: the organization uses this GitHub installation, so the App's pull request
   * webhooks reach its Org (spec 40.9). Throws when it could not be written; the owed call is tried again.
   */
  installationIndexed(installationId: string): Promise<void>;
  /** The knowledge repository setting the retired Work board held, read once (the `board` alarm). */
  boardRepository(): Promise<StoredRepository | null>;
  /** The organization's Account object, or null where it is not bound. */
  account(): TokenMinter | null;
  /** The attachments' object store, or null where none is configured: a delete is then nothing to do. */
  attachments(): Attachments | null;
  fetch: Fetch;
  /**
   * A turn as its session's log has it (025, section 8.8, "The cause of a change"): who wrote it and the
   * person's line it carries; with `words`, its input and when it was accepted (a hand-on's). Null for a
   * turn the log does not have. Optional: without it the logs are asked.
   */
  turnOf?(sessionId: string, turnId: string, words: boolean): Promise<TurnRead | null>;
}

export type TurnRead = TurnAuthor & { input: string | null; at: string | null };
const TURN_ID = /^tn_[0-9a-z]{4,40}$/;

const AGE_EVERY_MS = 60 * 60 * 1_000;

export class OrgDurableObject extends DurableObject<OrgEnv> implements OrgRpc {
  private store: Sql | null = null;
  private readonly emit = emitter("org", () => ({ org: this.ctx.id.name }), { env: () => this.env, waitUntil: (promise) => this.ctx.waitUntil(promise) });

  /** The organization's id: the object's name, else what the first principal said. */
  get org(): string {
    const name = this.ctx.id.name ?? feeds.metaOf(this.sql).org;
    if (!name) throw new Error("Org does not know its organization");
    return name;
  }

  out: OrgOut = {
    computer: (machine) => computerOf(this.env, machine),
    log: (sessionId) => logOf(this.env, sessionId),
    slack: () => slackOf(this.env, this.org),
    live: () => liveOf(this.env, this.org),
    created: async (sessionId, createdAt) => {
      await this.env.SERVERLESS_AGENTS_DB?.prepare("INSERT INTO session_creations (session_id, account_id, source, created_at) VALUES (?, ?, 'computer', ?) ON CONFLICT(session_id) DO NOTHING")
        .bind(computerSessionId(sessionId), this.org, new Date(createdAt).toISOString())
        .run();
    },
    installationIndexed: async (installationId) => {
      const db = this.env.SERVERLESS_AGENTS_DB;
      const account = this.out.account();
      if (!db || !account) return;
      const installation = await account.getGitHubInstallation(installationId);
      // Removed since: nothing to index; choosing a repository again checks it.
      if (!installation?.githubInstallationId) return;
      await db.prepare("INSERT OR REPLACE INTO github_installation_orgs (github_installation_id, account_id, installation_id) VALUES (?, ?, ?)")
        .bind(installation.githubInstallationId, this.org, installationId)
        .run();
    },
    boardRepository: async () =>
      this.env.WORK_INDEX ? ((this.env.WORK_INDEX.getByName(this.org) as unknown as { repository(): Promise<StoredRepository | null> }).repository()) : null,
    account: () => (this.env.ACCOUNTS ? (this.env.ACCOUNTS.getByName(this.org) as unknown as TokenMinter) : null),
    attachments: () => attachmentsOf(this.env),
    fetch: (url, init) => fetch(url, init),
  };

  /** The object's SQL, migrated on first use. */
  protected get sql(): Sql {
    if (!this.store) {
      this.store = sqlOf(this.ctx.storage);
      // Before `migrate`, so a store that counted folded steps runs the steps added since (schema.ts).
      if (normaliseFolded(this.store)) this.emit("org.folded_normalised");
      migrate(this.store, STEPS);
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
        const track = trackItRuns(sql, s);
        const session = sessions.apiSession(sql, s);
        const spec: StartSpec = {
          session,
          settings: session.settings,
          role: sessionIs(sql, s) === "start" ? { name: "start" } : track ? { name: "track", trackId: track.id } : null,
          ...(body.harness ? { harness: body.harness as string } : {}),
          ...(body.trace ? { trace: body.trace as string } : {}),
        };
        return this.out.computer(s.machine).start(spec);
      }
      case "Computer.setAccess": {
        const s = readSession(sql, sessionId);
        const access = accessOf(sql, sessionId);
        if (!s || !access) return;
        return this.out.computer(s.machine).setAccess(sessionId, access, sessions.adminsOf(sql));
      }
      case "Computer.stop":
        return this.out.computer((body.machine as string | undefined) ?? this.org).stop(sessionId);
      case "Computer.changed":
        return this.out.computer((body.machine as string | undefined) ?? this.org).changed("org");
      case "SessionLog.setAccess": {
        const access = accessOf(sql, sessionId);
        if (!access) return;
        return this.out.log(sessionId).setAccess(access);
      }
      case "SessionLog.accept": {
        if (!readSession(sql, sessionId)) return;
        // From whom the transaction owed it (a session's creator, a patch's caller), else the platform.
        const as = (body.principal as Principal | undefined) ?? platformPrincipal(this.org);
        const result = await this.out.log(sessionId).accept(as, { id: body.id as string, kind: body.kind as never, body: body.body, ...(body.trace ? { trace: body.trace as string } : {}) });
        // Not there or not allowed: nothing a retry changes. Full: later.
        if (!result.ok && result.code !== "not_found" && result.code !== "forbidden" && result.code !== "idempotency_conflict") throw new Error(result.code);
        return;
      }
      case "SessionLog.destroy":
        return this.out.log(sessionId).destroy();
      case "Slack.announce": {
        if (!readSession(sql, sessionId)) return;
        const { threadKey } = await this.out.slack().announce({ sessionId, parent: body.parent as string, brief: body.brief as string });
        sessions.setSlackThread(sql, sessionId, threadKey);
        return;
      }
      case "SessionLog.wake": {
        // A turn for a track's agent or a parent session: what changed since the wake was owed (spec 40.6).
        const input = areaDigest(sql, Date.now(), sessionId, body.fromN as number, body.toN as number) ?? work.digest(sql, sessionId, body.fromN as number, body.toN as number);
        return this.send("SessionLog.accept", { sessionId, id: body.id, kind: "turn", body: { input, ifBusy: "queue" } });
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
      case "Attachments.removeAll":
        return this.out.attachments()?.removeAll(attachmentPrefix(this.org, sessionId));
      default:
        throw new Error(`Org owes an unknown call: ${call}`);
    }
  }

  /** Send what is owed. Awaited by tests; a method leaves it to `waitUntil`. */
  drain(): Promise<void> {
    return owed.run(this.sql, (call, body) => this.send(call, body), Date.now(), this.emit);
  }

  private flush(): void {
    this.ctx.waitUntil(this.drain().catch(() => undefined));
  }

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
      // Armed by schema step 6 (schema-step6.ts): what the copy to areas and work left to ordinary transactions; re-arms itself until done.
      [AREAS_CARRY]: () => {
        areasCarry(sql, Date.now(), this.emit);
        this.flush();
      },
      // Armed by every transaction for the next check that falls due (area-wake.ts); a backlog re-arms it.
      [FOLLOW]: () => {
        follow(sql, Date.now());
        this.flush();
      },
      age: () => {
        work.age(sql, Date.now());
        alarms.set(sql, "age", Date.now() + AGE_EVERY_MS);
        this.flush();
      },
      // Armed by the attachment writes for the next row that falls due (org/attachments.ts); re-arms itself.
      [attachments.SWEEP_PURPOSE]: () => {
        attachments.sweep(sql, Date.now());
        this.flush();
      },
    });
  }

  /** Who called, recorded (sessions.ts `seen`) before what they asked. */
  private seen(p: Principal): void {
    sessions.seen(this.sql, p);
  }

  // ------------------------------------------------------------------ the directory

  async createSession(p: Principal, body: CreateSession): Promise<Reply<{ session: SessionRow; place: PlaceRow | null; duplicate: boolean }>> {
    this.seen(p);
    body = { ...body, ...(body.access !== undefined ? { access: await memberIds(body.access) } : {}) };
    const { person: _person, trace: _trace, analyticsUserId, ...hashed } = body;
    const hash = await hashOf(hashed);
    const out = sessions.createSession(this.sql, Date.now(), p, body, hash, this.org);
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
  private reportShare(p: Principal, fact: ShareFact): void {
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
      this.reportShare(p, shareFact(p, id, patch.access.mode, people));
    }
    this.flush();
    return out;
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

  /** The Slack actor only: `!access default open|owner`. Admins only (`admin_required`). */
  async setSlackAccessDefault(p: Principal, value: SlackAccessDefault): Promise<Reply<{ value: SlackAccessDefault }>> {
    this.seen(p);
    return sessions.setSlackAccessDefault(this.sql, p, value);
  }

  // ------------------------------------------------------------------ the feed and the work part

  async feed(p: Principal, q: { after?: string; kinds?: string[] }): Promise<FeedFrame | { reset: true; cursor: null }> {
    this.seen(p);
    return feeds.feed(this.sql, Date.now(), p, q);
  }

  async mutate(p: Principal, m: MutateRequest): Promise<MutateReply> {
    this.seen(p);
    const hash = await hashOf({ name: m.name, args: m.args });
    const out = feeds.mutate(this.sql, Date.now(), p, m, hash, await this.turnFacts(p, m));
    // What the mutation reports to analytics, if it does (`reportOf`): as often as it is accepted, a retry's replay too.
    const fact = "error" in out ? null : reportOf(p, m.name, m.args);
    if (fact) this.reportShare(p, fact);
    this.flush();
    return out;
  }

  /** A turn as its log has it; null when it has none, cannot be asked, or the id is not a turn's. */
  private async turnOf(sessionId: string, turnId: string, words: boolean): Promise<TurnRead | null> {
    if (!TURN_ID.test(turnId) || !readSession(this.sql, sessionId)) return null;
    try {
      if (this.out.turnOf) return await this.out.turnOf(sessionId, turnId, words);
      const log = logOf(this.env, sessionId);
      const author = await log.turnAuthor(turnId);
      if (!author) return null;
      if (!words) return { ...author, input: null, at: null };
      const read = await log.turn(turnId, {}, platformPrincipal(this.org));
      return { ...author, input: read.ok ? read.turn.input : null, at: read.ok ? read.turn.createdAt : null };
    } catch (error) {
      // A cause that cannot be read is no cause: the op is written without one, never with the caller's word for it.
      this.emit("org.turn_unread", { sessionId, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /**
   * What the logs say of the turn a call was made in and of the turn its `said` names (025, section
   * 8.8): the cause is the person's line the turn carries, else the turn itself. Asked before the transaction.
   */
  private async turnFacts(p: Principal, m: Pick<MutateRequest, "turn" | "args">): Promise<feeds.TurnFacts> {
    const facts: feeds.TurnFacts = {};
    if (p.kind !== "agent" || !p.session) return facts;
    if (m.turn !== undefined) {
      const author = await this.turnOf(p.session, m.turn, false);
      facts.cause = !author ? null : author.said ? { ...author.said, person: true } : { session: p.session, turn: m.turn, person: author.kind === "person" };
    }
    const named = saidOf((m.args as { said?: unknown } | null)?.said);
    if (named) {
      const author = await this.turnOf(named.session, named.turn, false);
      facts.said = author ? { ...named, person: author.kind === "person" || author.said !== null, ...(author.kind !== "person" && author.said ? { origin: author.said } : {}) } : null;
    }
    return facts;
  }

  async areaRead(p: Principal, q: AreaRead): Promise<AreaReadReply> {
    this.seen(p);
    const sql = this.sql;
    switch (q.read) {
      case "areas":
        return reads.areas(sql, p);
      case "sessions":
        return reads.sessions(sql, p, q);
      case "session":
        return reads.session(sql, p, q.sid);
      case "items":
        return reads.items(sql, Date.now(), p, q);
      case "item":
        return reads.item(sql, p, q.workId);
      case "results":
        return reads.results(sql, p, q);
      case "ops":
        return reads.ops(sql, Date.now(), p, q);
      case "notes": {
        const notes = reads.notes(sql, p, q.areaId);
        return notes ? { notes } : null;
      }
      case "notesRevisions": {
        const revisions = reads.notesRevisions(sql, p, q.areaId);
        return revisions ? { revisions } : null;
      }
    }
  }

  async tell(p: Principal, m: TellRequest): Promise<TellReply> {
    this.seen(p);
    if (p.kind !== "agent" || !p.session) return { ok: false, code: "forbidden", reason: "agents_only" };
    // The turn a hand-on names, and the person's words: from the log of the session they were said to.
    let said: SaidFacts | null = null;
    const named = m.handOn === true ? saidOf(m.said) : null;
    if (named) {
      const turn = await this.turnOf(named.session, named.turn, true);
      if (turn?.kind === "person") said = { ...named, person: true, by: turn.by, input: turn.input, at: turn.at };
      else if (turn?.said) {
        const origin = await this.turnOf(turn.said.session, turn.said.turn, true);
        if (origin?.kind === "person") said = { ...named, person: true, origin: turn.said, by: origin.by, input: origin.input, at: origin.at };
      }
    }
    const turnId = crockfordId("tn", 12, base64url.decode(await hashOf(["tell", this.org, p.session, m.id]))!);
    const out = tell(this.sql, Date.now(), p, { ...m, ...(named ? { said: named } : {}) }, turnId, said);
    this.flush();
    return out;
  }

  async threads(p: Principal, q: { earlier?: boolean; trackId?: string; before?: string; limit?: number }): Promise<{ rows: Row[]; next: string | null }> {
    this.seen(p);
    return work.threads(this.sql, p, q);
  }

  async thread(p: Principal, sessionId: string): Promise<{ rows: Row[] } | null> {
    this.seen(p);
    return work.thread(this.sql, p, sessionId);
  }

  async search(p: Principal, q: { q: string; limit?: number }): Promise<{ rows: Row[] }> {
    this.seen(p);
    return work.search(this.sql, p, q);
  }

  async result(p: Principal, id: string): Promise<ResultRow | null> {
    this.seen(p);
    return work.result(this.sql, p, id);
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

  async overview(p: Principal, q: OverviewQuery = {}): Promise<Overview | null> {
    this.seen(p);
    // Areas and work, and with them the tracks and threads of before until the clients are cut over.
    const areas = reads.overview(this.sql, Date.now(), p, q);
    return areas ? { ...work.overview(this.sql, p), ...areas } : null;
  }

  async trackAgent(p: Principal): Promise<string | null> {
    this.seen(p);
    return work.trackAgent(this.sql, p);
  }

  async doc(p: Principal, trackId: string): Promise<Row | null> {
    this.seen(p);
    return work.doc(this.sql, p, trackId);
  }

  async docRevisions(p: Principal, trackId: string, rev?: number): Promise<DocRev[]> {
    this.seen(p);
    return work.docRevisions(this.sql, p, trackId, rev);
  }

  async review(p: Principal, resultId: string): Promise<ReviewRow | null> {
    this.seen(p);
    return work.review(this.sql, p, resultId);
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
  }

  async access(sessionId: string): Promise<Access | null> {
    return sessions.access(this.sql, sessionId);
  }

  async dead(): Promise<Dead[]> {
    return owed.dead(this.sql);
  }

  async forHost(machine: string): Promise<{ sessions: { sessionId: string; access: Access }[]; admins: string[]; knowledge: string | null; ci: OrgCiSettings }> {
    return sessions.forHost(this.sql, machine);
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
