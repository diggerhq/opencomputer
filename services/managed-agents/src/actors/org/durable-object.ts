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
import { errorText, owed, type Dead } from "../../durable/outbox.js";
import { platformPrincipal, type Access, type Principal } from "../../auth/principal.js";
import { sqlOf, type Sql } from "../../durable/sql.js";
import { unavailable } from "../../durable/unavailable.js";
import { type ComputerRpc, type StartSpec } from "../computer/contract.js";
import { type Attachment, type AttachmentFailure, type AttachmentMeta, type AttachmentSpec, type CreateSession, type DocRev, type FeedFrame, type GrantingInstallation, type RepositoriesQuery, type Repository, type RepositoryChoice, type ListQuery, type MachinePub, type MutateReply, type MutateRequest, type Occurrence, type OrgExport, type OrgExportTooLarge, type OrgRpc, type OrgCiSettings, type OrgSettings, type OrgSettingsPatch, type Overview, type Page, type PullPub, type ResultRow, type ReviewRow, type Row, type SessionPage, type SessionPatch, type SessionRow, type SlackAccessDefault, type SummaryPub, type ThreadLinks } from "./contract.js";
import { type LiveRpc } from "../live/contract.js";
import { type Reply } from "../../durable/rpc-reply.js";
import { type SessionLogRpc } from "../session-log/contract.js";
import { type SlackRpc } from "../slack/contract.js";
import { computerSessionId } from "../../host-protocol/session-key.js";
import { memberId, mintId } from "../../ids/session-ids.js";
import { begunOf, begunText, begunTold, begunTurn, ROUTE_DUE, routesDue } from "./actor.js";
import { cursor } from "../../durable/cursor.js";
import * as feeds from "./feed.js";
import * as repositories from "./repository.js";
import type { Fetch, StoredRepository, TokenMinter } from "./repository.js";
import { completeFolded, START_PURGE, STEPS, turnless } from "./schema.js";
import * as sessions from "./sessions.js";
import * as surfaces from "./surfaces.js";
import { slackSurface, type SurfaceSpec } from "../../ids/surface-ids.js";
import { ciSettings } from "./ci-settings.js";
import { accessOf } from "./access.js";
import { sessionCreatedFact, shareFact } from "./session-analytics.js";
import { capturePostHog } from "../../telemetry/posthog.js";
import * as attachments from "./attachments.js";
import { attachmentKey, attachmentPrefix, attachmentsOf, type Attachments, type AttachmentsEnv } from "../../attachments/store.js";
import { readSession, type SessionRec } from "./records.js";
import { transact, type PublishOwed } from "./tx.js";
import { deleteThread } from "./mutations/thread.js";
import { LINKS_DUE, linksOf, readLinks } from "./links.js";
import { pageOf } from "./page.js";
import * as work from "./work.js";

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
  computer(machine: string): Pick<ComputerRpc, "start" | "stop" | "setAccess" | "setSurfaces" | "changed" | "accessCarry">;
  log(sessionId: string): Pick<SessionLogRpc, "setAccess" | "accept" | "destroy" | "events">;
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
}

const AGE_EVERY_MS = 60 * 60 * 1_000;

/** An export's ceiling, in characters of JSON: under what one call between objects carries, and a fraction of this object's memory. */
const EXPORT_MAX_CHARS = 24 * 1024 * 1024;
/** What an export takes: Org's own tables and `_migrations`; never SQLite's, the platform's, or the kit's other `_` tables. */
const exported = (name: string) => name === "_migrations" || !(name.startsWith("_") || name.startsWith("sqlite_"));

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
        const spec: StartSpec = {
          session,
          settings: session.settings,
          // The only role left (design 026) is a person's actor's, whose runner gives it its own tools (org/actor.ts).
          role: s.role === "actor" ? { name: "actor" } : null,
          ...(body.harness ? { harness: body.harness as string } : {}),
          ...(body.trace ? { trace: body.trace as string } : {}),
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
      case "Computer.stop":
        if (body.machine === "") return;
        return this.out.computer((body.machine as string | undefined) ?? this.org).stop(sessionId);
      case "Computer.changed":
        if (body.machine === "") return;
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
        const result = await this.out.log(sessionId).accept(as, { id: body.id as string, kind: body.kind as never, body: body.body, ...(body.trace ? { trace: body.trace as string } : {}), ...(body.cause ? { cause: body.cause as string } : {}) });
        // Not there or not allowed: nothing a retry changes. Full: later.
        if (!result.ok && result.code !== "not_found" && result.code !== "forbidden" && result.code !== "idempotency_conflict") throw new Error(result.code);
        return;
      }
      case "SessionLog.destroy":
        return this.out.log(sessionId).destroy();
      case "Slack.announce": {
        if (!readSession(sql, sessionId)) return;
        const { threadKey } = await this.out.slack().announce({ sessionId, parent: body.parent as string, brief: body.brief as string });
        sessions.setSlackThread(sql, Date.now(), sessionId, threadKey, await slackSurface(sessionId, threadKey));
        this.flush();
        return;
      }
      case "SessionLog.wake": {
        // A turn for a parent: what the threads under it reported since the wake was owed (design 026 5.5).
        // Queued behind a turn under way, never steered into it. A parent Done by now is not woken (5.4).
        const parent = readSession(sql, sessionId);
        if (!parent || parent.done_at !== null) return;
        const { text, from } = work.digest(sql, sessionId, body.fromN as number, body.toN as number);
        if (from.length === 0) return;
        const cause = from.length === 1 ? `report:${from[0]}` : "platform:report";
        return this.send("SessionLog.accept", { sessionId, id: body.id, kind: "turn", body: { input: text, ifBusy: "queue" }, cause });
      }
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
      // A deleted attachment's object (work 126). Owed before a row kept its key, the body has none: it is under the session.
      case "Attachments.delete":
        return this.out.attachments()?.delete(attachmentKey(this.org, (body.key as string | undefined) ?? `${sessionId}/${body.id as string}`));
      // A removed session's objects, owed before each was deleted by its key. Not owed any more: goes once none is left (a day's tries).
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

  async createSession(p: Principal, body: CreateSession): Promise<Reply<{ session: SessionRow; place: null; duplicate: boolean }>> {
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

  async forHost(machine: string): ReturnType<OrgRpc["forHost"]> {
    return sessions.forHost(this.sql, machine);
  }

  async addSurface(sessionId: string, surface: SurfaceSpec): Promise<void> {
    sessions.addSurface(this.sql, Date.now(), sessionId, surface);
    this.flush();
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

  async attachmentCreate(p: Principal, sessionId: string, id: string, spec: AttachmentSpec): Promise<Reply<{ attachment: Attachment; key: string; created: boolean }>> {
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

  async attachmentRead(p: Principal, id: string): Promise<Reply<{ attachment: Attachment; key: string }>> {
    this.seen(p);
    return attachments.read(this.sql, p, id);
  }

  async attachmentList(p: Principal, sessionId: string): Promise<Reply<{ attachments: Attachment[] }>> {
    this.seen(p);
    return attachments.list(this.sql, p, sessionId);
  }

  async attachmentDelete(p: Principal, id: string): Promise<Reply<Record<never, never>>> {
    this.seen(p);
    const out = attachments.remove(this.sql, Date.now(), p, id);
    this.flush();
    return out;
  }

  async attachmentReserve(p: Principal, sessionId: string, turnId: string, messageId: string | null, ids: string[]): Promise<Reply<{ attachments: AttachmentMeta[] }>> {
    this.seen(p);
    return attachments.reserve(this.sql, Date.now(), p, sessionId, turnId, messageId, ids);
  }
}
