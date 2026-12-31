import { describe, expect, it, vi } from "vitest";

import type { DeliveredOutcome, InboxEntry, InboxKind } from "../src/actors/session-log/contract.js";
import type { ApiEvent, LogSummary } from "../src/api-objects/objects.js";
import { matchApiRoute } from "../src/http/api/route-table.js";
import { writeParams } from "../src/http/api/session-input.js";
import { ComputerKeys } from "../src/actors/computer/held-for-org/keys/keys.js";
import type { CalvinGatewayToHost } from "../src/host-protocol/frames.js";
import { type CalvinPerson, personFor, personForMember } from "../src/host-protocol/person.js";
import type { AppendResult, EpochTail, RecoverInput, RecoverResult } from "../src/actors/session-log/contract.js";
import type { ApiRequest } from "../src/actors/computer/contract.js";
import {
  ComputerSessionsApi,
  type Ahead,
  GAP_CLOSE_INTERVAL_MS,
  JOURNAL_OUT_MOST,
  RECOVER_AFTER_MS,
  PREPARE_WAITS_MS,
  PLAN_AWAITED_MS,
} from "../src/actors/computer/session-drain.js";
import { ApiTelemetry } from "../src/actors/computer/telemetry/api.js";
import { createTelemetry } from "../src/telemetry/emitter.js";
import type { SessionsApiDeps } from "../src/actors/computer/session-drain.js";
import { sqlStorage } from "./fixtures/computer-sql.js";
import type { Sql } from "../src/durable/sql.js";
import { migrate } from "../src/durable/migrations.js";
import { owed } from "../src/durable/outbox.js";

/**
 * Work 084: the session API in the Computer DO against a fake v4 host and a fake SessionLog.
 * Epoch fencing, minSeq and the journal's order first; then create, writes, visibility, recovery
 * and the Slack path.
 */

const ORG = "org_sessions";
const OWNER = "usr_01jabcdefghjkmnpqrstvwxyz0";
const SID = "cs_7f3a9k2m4q8r1t6v";

const caller = (member = OWNER, { admin = false, ...extra }: Partial<ApiRequest> & { admin?: boolean } = {}): ApiRequest => ({
  principal: {
    org: ORG,
    subject: member,
    kind: "key",
    via: "opc",
    scopes: ["sessions:read", "sessions:write", "asks:answer"],
    audiences: ["org", `member:${member}`],
    admin,
    credential: { id: "key_test", expiresAt: null },
  },
  name: member === OWNER ? "Owner" : "Mo",
  email: null,
  client: "opc/0.1.0",
  requestId: "req_test0001",
  ...extra,
});

function summary(_sessionId: string, lastSeq: number, logEpoch: number, extra: Partial<LogSummary> = {}): LogSummary {
  return {
    lastSeq,
    logEpoch,
    epochStartSeq: 1,
    status: "idle",
    title: null,
    settings: null,
    activeTurnId: null,
    queued: [],
    asks: [],
    subagents: [],
    lastTurn: null,
    lastText: null,
    context: { usedTokens: null, windowTokens: null },
    lastActiveAt: null,
    syncedAt: null,
    ...extra,
  };
}

/** A SessionLog that keeps seqs contiguous per epoch, as session-log.ts does. */
class FakeLog {
  ack = 0;
  epoch = 1;
  appends: Array<{ epoch: number; seqs: number[] }> = [];
  recovered: RecoverInput[] = [];
  delay = 0;
  constructor(readonly sessionId: string) {}
  /** Batches it was sent, by first seq, as they came: before any wait. */
  sent: number[] = [];
  /** Answers held back, by first seq, until each is called. */
  held = new Map<number, () => void>();
  hold = false;
  /** The next append fails as a call that did not reach the log does. */
  lose = false;
  /** The next append is stored and its answer fails. */
  loseAnswer = false;
  /** One at a time, as the log's own queue. */
  private writing: Promise<unknown> = Promise.resolve();
  async append(identity: unknown, epoch: number, events: ApiEvent[]): Promise<AppendResult> {
    const first = events[0]!.seq;
    this.sent.push(first);
    if (this.lose) {
      this.lose = false;
      throw new Error("lost");
    }
    const run = this.writing.then(() => this.store(identity, epoch, events));
    this.writing = run;
    const result = await run;
    if (this.loseAnswer) {
      this.loseAnswer = false;
      throw new Error("answer lost");
    }
    if (this.hold) await new Promise<void>((r) => this.held.set(first, r));
    return result;
  }
  private async store(_identity: unknown, epoch: number, events: ApiEvent[]): Promise<AppendResult> {
    if (this.delay) await new Promise((r) => setTimeout(r, this.delay));
    this.appends.push({ epoch, seqs: events.map((e) => e.seq) });
    if (epoch < this.epoch) return { ok: false, reason: "stale_epoch", logEpoch: this.epoch, ack: this.ack };
    const first = events[0]!.seq;
    if (epoch > this.epoch) {
      this.epoch = epoch;
      this.ack = Math.min(this.ack, first - 1);
    }
    if (first > this.ack + 1) return { ok: false, reason: "gap", logEpoch: this.epoch, ack: this.ack };
    this.ack = Math.max(this.ack, events[events.length - 1]!.seq);
    return { ok: true, ack: this.ack, summary: summary(this.sessionId, this.ack, this.epoch, { title: "From the log" }) };
  }
  epochStartSeq = 1;
  tailReads = 0;
  /** Holds `recover` until it resolves (a cross-DO RPC in flight). */
  gate: Promise<void> | null = null;
  async recover(input: RecoverInput): Promise<RecoverResult> {
    this.recovered.push(input);
    if (this.gate) await this.gate;
    if (input.epoch <= this.epoch) return { ok: false, reason: "stale_epoch", logEpoch: this.epoch, ack: this.ack };
    this.epoch = input.epoch;
    this.epochStartSeq = this.ack + 1;
    this.ack += 2;
    return {
      ok: true,
      ack: this.ack,
      summary: summary(this.sessionId, this.ack, this.epoch, { status: "suspended", epochStartSeq: this.epochStartSeq }),
      tail: this.tail(),
    };
  }
  async epochTail(): Promise<EpochTail | null> {
    this.tailReads++;
    if (this.delay) await new Promise((r) => setTimeout(r, this.delay));
    return this.tail();
  }
  private tail(): EpochTail {
    const tail: ApiEvent[] = [];
    for (let seq = this.epochStartSeq; seq <= this.ack; seq++) tail.push(event(seq, this.sessionId));
    return { epoch: this.epoch, startSeq: this.epochStartSeq, lastSeq: this.ack, tail };
  }
  turns = new Map<string, unknown>();
  async turn(turnId: string) {
    const turn = this.turns.get(turnId);
    return turn ? { ok: true as const, turn, lastSeq: this.ack } : { ok: false as const, error: "turn_not_found" as const };
  }
  async progress() {}
  entries: InboxEntry[] = [];
  outcomes: Array<{ id: string; outcome: DeliveredOutcome }> = [];
  async inbox() {
    return { entries: this.entries, epoch: this.epoch, lastSeq: this.ack };
  }
  async delivered(id: string, outcome: DeliveredOutcome) {
    this.outcomes.push({ id, outcome });
    this.entries = this.entries.filter((e) => e.id !== id);
  }
}

const entry = (id: string, kind: InboxKind, body: unknown = {}): InboxEntry => ({
  id,
  kind,
  body,
  by: `user:${OWNER}`,
  actor: { subject: OWNER, kind: "key", via: "opc", admin: false },
  trace: null,
  at: 0,
  surfaceId: null,
});

const event = (seq: number, sessionId = SID): ApiEvent => ({
  id: `ev_${String(seq).padStart(16, "0")}`,
  seq,
  createdAt: new Date(1_800_000_000_000 + seq).toISOString(),
  sessionId,
  turnId: null,
  type: "message.received",
  actor: null,
  data: {},
});

function fixture(options: { protocol?: number | null; status?: "ready" | "asleep" | "not_set_up"; admitted?: boolean | "throws"; ticketKey?: boolean; wireUrl?: string; events?: Record<string, any>[]; telemetry?: ApiTelemetry; ahead?: Ahead; routeSession?: SessionsApiDeps["routeSession"]; planRefusal?: string | "throws" | (() => Promise<string | undefined>); secretsFor?: SessionsApiDeps["secretsFor"] } = {}) {
  const sql = sqlStorage();
  sql.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE alarms (purpose TEXT PRIMARY KEY, at INTEGER);
    CREATE TABLE sessions (
      runner_key TEXT PRIMARY KEY, team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
      owner_id TEXT, title TEXT NOT NULL, mode TEXT, model TEXT, sdk_session_id TEXT, fork_path TEXT, status TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  const logs = new Map<string, FakeLog>();
  const logOf = (id: string) => {
    let log = logs.get(id);
    if (!log) logs.set(id, (log = new FakeLog(id)));
    return log;
  };
  const sent: CalvinGatewayToHost[] = [];
  const closed: Array<[number, string]> = [];
  const recovers: number[] = [];
  const pendingWork: Promise<unknown>[] = [];
  let clock = 1_800_000_000_000;
  const state = { protocol: options.protocol === undefined ? 6 : options.protocol, machineGone: false, wakes: 0, aheads: 0, admissions: [] as string[], otherOwed: [] as Array<[string, unknown]>, links: new Map<string, string>() };
  const settings = new Map<string, string>();
  const env = {
    SESSION_LOG: { getByName: (id: string) => logOf(id) },
    ...(options.ticketKey ? { WIRE_TICKET_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" } : {}),
    ...(options.wireUrl ? { WIRE_PUBLIC_URL: options.wireUrl } : {}),
    // The catalog events to calvin_events, posted to `options.events`.
    ...(options.events ? { TINYBIRD_API_URL: "https://tb.test", TINYBIRD_APPEND_TOKEN: "p.append" } : {}),
  } as never;
  const keys = new ComputerKeys({ sql, kv: undefined, organizationId: () => ORG, tunnelId: () => "tun", revoked: () => {}, waitUntil: () => {} });
  /** The host answers each `api` frame with this (by method). */
  const answers = new Map<string, (frame: Extract<CalvinGatewayToHost, { t: "api" }>) => { result?: unknown; error?: unknown } | null>();
  // The shared actor module's tables on the same storage (the drains owed here).
  const store: Sql = { exec: <T>(query: string, ...params: unknown[]) => sql.exec(query, ...params).toArray() as T[], transaction: (fn) => fn(), arm: () => {} };
  migrate(store, []);
  const api: ComputerSessionsApi = new ComputerSessionsApi({
    sql,
    store,
    env,
    organizationId: () => ORG,
    host: () => (state.protocol === null ? undefined : {}),
    routeSession: options.routeSession,
    live: () => ({ publish: async () => ({ head: "" }) }) as never,
    publishedBot: (bot) => ({ id: bot, revision: 1, repos: [] }),
    ...(options.secretsFor ? { secretsFor: options.secretsFor } : {}),
    send: (frame) => {
      if (state.protocol === null) return false;
      sent.push(frame);
      if (frame.t === "api") {
        const answer = answers.get(frame.method)?.(frame);
        if (answer) queueMicrotask(() => void api.onHostFrame({ t: "api-result", id: frame.id, ...answer } as never));
      }
      return true;
    },
    closeHost: (code, reason) => closed.push([code, reason]),
    wake: async () => {
      state.wakes++;
    },
    computerStatus: () => options.status ?? "ready",
    planRefusal: async () => {
      if (options.planRefusal === "throws") throw new Error("billing down");
      if (typeof options.planRefusal === "function") return options.planRefusal();
      return options.planRefusal;
    },
    admitted: async (row) => {
      state.admissions.push(row.sessionId);
      if (options.admitted === "throws") throw new Error("billing down");
      return options.admitted === false ? { refused: "Your organization is out of credits." } : true;
    },
    wakeAhead: async () => {
      state.aheads++;
      return options.ahead ?? "up";
    },
    sendOwed: async (call, body) => void state.otherOwed.push([call, body]),
    slackPerson: (slackUserId): CalvinPerson => personFor(slackUserId, { name: "Owner", email: "owner@example.com" }),
    linkOfSlack: (slackUserId) => state.links.get(slackUserId),
    slackTeamId: () => "T1",
    keys,
    tunnelId: () => "tun",
    waitUntil: (p) => void pendingWork.push(p),
    scheduleRecover: async (at) => void recovers.push(at),
    setting: (key) => settings.get(key),
    put: (key, value) => void settings.set(key, value),
    machineGone: () => state.machineGone,
    now: () => clock,
    ...(options.telemetry ? { telemetry: options.telemetry } : {}),
    ...(options.events
      ? {
          telemetryFetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
            for (const line of String(init?.body).split("\n")) options.events!.push(JSON.parse(line));
            return new Response(null, { status: 202 });
          }) as typeof fetch,
        }
      : {}),
  });
  return {
    api,
    sql,
    store,
    sent,
    closed,
    recovers,
    logs,
    logOf,
    answers,
    state,
    settings,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
    pending: () => pendingWork.splice(0),
    frames: <T extends CalvinGatewayToHost["t"]>(t: T) => sent.filter((f): f is Extract<CalvinGatewayToHost, { t: T }> => f.t === t),
  };
}

/** A session started here by Org (a `start`), owned by `member`. */
async function created(f: ReturnType<typeof fixture>, id = SID, member = OWNER) {
  const at = new Date(f.now()).toISOString();
  const settings = { model: null, effort: null, mode: "auto", speed: null };
  await f.api.start({
    session: {
      id, title: "A thread", status: "idle", archived: false,
      owner: { id: member, name: member === OWNER ? "Owner" : "Mo", email: null },
      origin: { type: "api", client: null, slack: null },
      settings, metadata: {}, machine: ORG, role: null, createdAt: at, lastActiveAt: at,
    },
    settings,
    role: null,
    bot: null,
  } as never);
}

describe("journal: single writer, no gaps, no duplicates", () => {

  it("appends one session's batches in arrival order, even when the log is slow", async () => {
    const f = fixture();
    await created(f);
    f.logOf(SID).delay = 5;
    await Promise.all([f.api.journal(SID, 1, [event(1)]), f.api.journal(SID, 1, [event(2)]), f.api.journal(SID, 1, [event(3)])]);
    expect(f.logOf(SID).appends.map((a) => a.seqs[0])).toEqual([1, 2, 3]);
    expect(f.frames("journal-ack").map((a) => a.seq)).toEqual([1, 2, 3]);
  });

  it("a burst of batches is with the log before the first is answered, and acked in order", async () => {
    const f = fixture();
    await created(f);
    const log = f.logOf(SID);
    log.hold = true;
    const done = Promise.all([1, 2, 3, 4].map((seq) => f.api.journal(SID, 1, [event(seq)])));
    // Sent as each frame came: none waits for the answer of the one before it.
    expect(log.sent).toEqual([1, 2, 3, 4]);
    await vi.waitFor(() => expect(log.held.size).toBe(4));
    expect(f.frames("journal-ack")).toEqual([]);
    // The last answers first: nothing is acked past a batch whose answer is not here.
    log.held.get(4)!();
    log.held.get(2)!();
    await new Promise((r) => setTimeout(r, 0));
    expect(f.frames("journal-ack")).toEqual([]);
    log.held.get(1)!();
    await vi.waitFor(() => expect(f.frames("journal-ack").map((a) => a.seq)).toEqual([1, 2]));
    log.held.get(3)!();
    await done;
    expect(f.frames("journal-ack").map((a) => a.seq)).toEqual([1, 2, 3, 4]);
  });

  it("at most JOURNAL_OUT_MOST appends of a session are out: the batches past it go in order as their turn comes", async () => {
    const f = fixture();
    await created(f);
    const log = f.logOf(SID);
    log.hold = true;
    const all = Array.from({ length: JOURNAL_OUT_MOST + 3 }, (_, i) => i + 1);
    const done = Promise.all(all.map((seq) => f.api.journal(SID, 1, [event(seq)])));
    const out = all.slice(0, JOURNAL_OUT_MOST);
    await vi.waitFor(() => expect(log.held.size).toBe(JOURNAL_OUT_MOST));
    expect(log.sent).toEqual(out);
    // All but the first answered: nothing is taken, so nothing more is sent.
    for (const seq of out.slice(1)) log.held.get(seq)!();
    await new Promise((r) => setTimeout(r, 0));
    expect(log.sent).toEqual(out);
    expect(f.frames("journal-ack")).toEqual([]);
    log.held.get(1)!();
    // One held behind another is not sent ahead of it, though fewer than the bound are out by then.
    for (const seq of all.slice(JOURNAL_OUT_MOST)) {
      await vi.waitFor(() => expect(log.held.has(seq)).toBe(true));
      expect(log.sent).toEqual(all.slice(0, seq));
      log.held.get(seq)!();
    }
    await done;
    expect(log.sent).toEqual(all);
    expect(f.frames("journal-ack").map((a) => a.seq)).toEqual(all);
    // The session is at rest: the next burst goes out at once again.
    log.held.clear();
    const more = [1, 2].map((n) => f.api.journal(SID, 1, [event(all.length + n)]));
    expect(log.sent.slice(-2)).toEqual([all.length + 1, all.length + 2]);
    await vi.waitFor(() => expect(log.held.size).toBe(2));
    for (const release of log.held.values()) release();
    await Promise.all(more);
    expect(f.frames("journal-ack").at(-1)!.seq).toBe(all.length + 2);
  });

  it("a batch whose answer was lost after the log stored it is acked by the next one's answer", async () => {
    const f = fixture();
    await created(f);
    const log = f.logOf(SID);
    log.loseAnswer = true;
    await Promise.all([f.api.journal(SID, 1, [event(1)]), f.api.journal(SID, 1, [event(2)])]);
    expect(log.ack).toBe(2);
    expect(f.frames("journal-ack").map((a) => a.seq)).toEqual([2]);
    expect(f.closed).toEqual([]);
  });

  it("a batch that did not reach the log: those sent behind it are a gap, none is acked, and the host resends", async () => {
    const f = fixture();
    await created(f);
    await f.api.journal(SID, 1, [event(1)]);
    f.logOf(SID).lose = true;
    await Promise.all([f.api.journal(SID, 1, [event(2)]), f.api.journal(SID, 1, [event(3)]), f.api.journal(SID, 1, [event(4)])]);
    expect(f.frames("journal-ack").map((a) => a.seq)).toEqual([1]);
    expect(f.closed).toEqual([[4010, "journal gap"]]);
    // The host resends from its ack.
    await f.api.journal(SID, 1, [event(2), event(3), event(4)]);
    expect(f.frames("journal-ack").map((a) => a.seq)).toEqual([1, 4]);
  });

  it("an epoch asked for behind a batch is read after it", async () => {
    const f = fixture();
    await created(f);
    const log = f.logOf(SID);
    log.delay = 5;
    const reads = log.tailReads;
    await Promise.all([f.api.journal(SID, 1, [event(1)]), f.api.journal(SID, 1, [])]);
    expect(log.sent).toEqual([1]);
    expect(log.tailReads).toBe(reads + 1);
    expect(f.frames("journal-ack").map((a) => a.seq)).toEqual([1]);
  });

  it("a gap is never acked: the socket closes (4010) so the host resends from its ack, at most every 30 s", async () => {
    const f = fixture();
    await created(f);
    await f.api.journal(SID, 1, [event(1)]);
    await f.api.journal(SID, 1, [event(3)]);
    await f.api.journal(SID, 1, [event(4)]);
    expect(f.closed).toEqual([[4010, "journal gap"]]);
    expect(f.frames("journal-ack").map((a) => a.seq)).toEqual([1]);
    f.advance(GAP_CLOSE_INTERVAL_MS);
    await f.api.journal(SID, 1, [event(5)]);
    expect(f.closed).toHaveLength(2);
  });

  it("drops a batch for a session it does not know", async () => {
    const f = fixture();
    await f.api.journal("cs_0000000000000000", 1, [event(1, "cs_0000000000000000")]);
    expect(f.logs.size).toBe(0);
  });
});

describe("writes: every one through the inbox and the drain (spec 36.2, 36.3)", () => {
  it("compact, suspend, resume, turn cancel and subagent stop are each their host method, keyed by the entry", async () => {
    const f = fixture();
    await created(f);
    for (const method of ["sessions.compact", "sessions.suspend", "sessions.resume", "turns.cancel", "subagents.stop"]) {
      f.answers.set(method, (frame) => ({ result: { method: frame.method } }));
    }
    f.logOf(SID).entries = [
      entry("ie_0000000000000001", "compact", { instructions: "short" }),
      entry("ie_0000000000000002", "suspend", { ifIdle: true }),
      entry("ie_0000000000000003", "resume"),
      entry("ie_0000000000000004", "cancel", { turnId: "tn_4m8q2x7c1v9b" }),
      entry("ie_0000000000000005", "stop", { subagentId: "sa_000000000001" }),
    ];
    await f.api.drain(SID);
    expect(f.frames("api").map((frame) => [frame.method, frame.idempotencyKey, frame.params])).toEqual([
      ["sessions.compact", "ie_0000000000000001", { instructions: "short", sessionId: SID }],
      ["sessions.suspend", "ie_0000000000000002", { ifIdle: true, sessionId: SID }],
      ["sessions.resume", "ie_0000000000000003", { sessionId: SID }],
      ["turns.cancel", "ie_0000000000000004", { turnId: "tn_4m8q2x7c1v9b", sessionId: SID }],
      ["subagents.stop", "ie_0000000000000005", { subagentId: "sa_000000000001", sessionId: SID }],
    ]);
    expect(f.logOf(SID).outcomes.map((o) => o.outcome)).toEqual([
      { ok: true, result: { method: "sessions.compact" } },
      { ok: true, result: { method: "sessions.suspend" } },
      { ok: true, result: { method: "sessions.resume" } },
      { ok: true, result: { method: "turns.cancel" } },
      { ok: true, result: { method: "subagents.stop" } },
    ]);
  });

  it("a turn's attachments (work 126) ride on the frame, not in params: the runner takes an unknown param as an error", async () => {
    const f = fixture();
    await created(f);
    f.answers.set("turns.send", () => ({ result: { turn: {}, delivery: "started", duplicate: false, seq: 1 } }));
    const attachments = [{ id: "at_0000000000000001", name: "notes.txt", mimetype: "text/plain", bytes: 5 }];
    f.logOf(SID).entries = [
      entry("tn_4m8q2x7c1v9b", "turn", { input: "see the file", ifBusy: "queue", attachments }),
      entry("tn_4m8q2x7c1v9c", "turn", { input: "no file", ifBusy: "queue" }),
    ];
    await f.api.drain(SID);
    const frames = f.frames("api");
    expect(frames.map((frame) => [frame.params, frame.attachments])).toEqual([
      [{ input: "see the file", ifBusy: "queue", sessionId: SID, turnId: "tn_4m8q2x7c1v9b" }, attachments],
      [{ input: "no file", ifBusy: "queue", sessionId: SID, turnId: "tn_4m8q2x7c1v9c" }, undefined],
    ]);
    expect(frames[1]).not.toHaveProperty("attachments");
  });

  it("a message's surface and the session's set ride on the frame (design 022 3.1); a frame names neither before Org gave them", async () => {
    const f = fixture();
    await created(f);
    f.answers.set("turns.send", () => ({ result: { turn: {}, delivery: "started", duplicate: false, seq: 1 } }));
    f.logOf(SID).entries = [entry("tn_4m8q2x7c1v9b", "turn", { input: "before", ifBusy: "queue" })];
    await f.api.drain(SID);
    expect(f.frames("api")[0]).not.toHaveProperty("surfaceId");
    expect(f.frames("api")[0]).not.toHaveProperty("surfaces");
    const surfaces = [{ id: "sf_aaaaaaaaaaaaaaaa", kind: "app", link: { slack: null, client: null }, since: "2026-11-30T00:00:00.000Z" }];
    f.api.setSurfaces(SID, surfaces);
    f.logOf(SID).entries = [{ ...entry("tn_4m8q2x7c1v9c", "turn", { input: "after", ifBusy: "queue" }), surfaceId: "sf_aaaaaaaaaaaaaaaa" }];
    await f.api.drain(SID);
    expect(f.frames("api")[1]).toMatchObject({ surfaceId: "sf_aaaaaaaaaaaaaaaa", surfaces, actor: { via: "opc" } });
    // Beside `params`, not in them: an older runner reads the frame's fields it knows and refuses an unknown param.
    expect(f.frames("api")[1]!.params).toEqual({ input: "after", ifBusy: "queue", sessionId: SID, turnId: "tn_4m8q2x7c1v9c" });
  });

  it("a set shorter than the one kept is a late read and is ignored: a surface is never removed (X20)", async () => {
    const f = fixture();
    await created(f);
    f.answers.set("turns.send", () => ({ result: { turn: {}, delivery: "started", duplicate: false, seq: 1 } }));
    const app = { id: "sf_aaaaaaaaaaaaaaaa", kind: "app", link: { slack: null, client: null }, since: "2026-11-30T00:00:00.000Z" };
    const opc = { id: "sf_bbbbbbbbbbbbbbbb", kind: "opc", link: { slack: null, client: null }, since: "2026-11-30T00:01:00.000Z" };
    f.api.setSurfaces(SID, [app, opc]);
    f.api.setSurfaces(SID, [app]);
    f.logOf(SID).entries = [entry("tn_4m8q2x7c1v9b", "turn", { input: "hi", ifBusy: "queue" })];
    await f.api.drain(SID);
    expect(f.frames("api")[0]!.surfaces).toEqual([app, opc]);
  });

  it("an entry a person wrote from the app before the rename goes as `app` (X14)", async () => {
    const f = fixture();
    await created(f);
    f.answers.set("turns.send", () => ({ result: { turn: {}, delivery: "started", duplicate: false, seq: 1 } }));
    const old = entry("tn_4m8q2x7c1v9b", "turn", { input: "hi", ifBusy: "queue" });
    f.logOf(SID).entries = [{ ...old, actor: { ...old.actor, via: "dashboard" } }];
    await f.api.drain(SID);
    expect(f.frames("api")[0]!.actor.via).toBe("app");
  });

  it("a turn goes to the runner with its sender's name, so every surface shows who wrote it", async () => {
    const f = fixture();
    await created(f);
    f.answers.set("turns.send", () => ({ result: { turn: {}, delivery: "started", duplicate: false, seq: 1 } }));
    const said = entry("tn_4m8q2x7c1v9b", "turn", { input: "hi", ifBusy: "queue" });
    f.logOf(SID).entries = [{ ...said, actor: { ...said.actor, subject: "usr_teammate", name: "Ada Lovelace" } }];
    await f.api.drain(SID);
    expect(f.frames("api")[0]!.actor).toMatchObject({ id: "usr_teammate", name: "Ada Lovelace" });
  });

  it("a Slack turn routes its model as the Slack user who posted it; a body from any other caller names nobody", async () => {
    const routed: Array<[string | undefined, string | undefined]> = [];
    const f = fixture({ routeSession: async (session, member, slackUser) => (routed.push([member, slackUser]), { session }) });
    await created(f);
    f.answers.set("turns.send", () => ({ result: { turn: {}, delivery: "started", duplicate: false, seq: 1 } }));
    const fromSlack = { ...entry("tn_4m8q2x7c1v9b", "turn", { input: "hi", slack: { userId: "U2" } }), actor: { subject: "usr_linked", kind: "member" as const, via: "slack" as const, admin: false } };
    f.logOf(SID).entries = [fromSlack, entry("tn_4m8q2x7c1v9c", "turn", { input: "hi", slack: { userId: "U1" } })];
    await f.api.drain(SID);
    // The deliveries' routes (a `start` before them routes as the owner).
    expect(routed.slice(-2)).toEqual([
      ["usr_linked", "U2"],
      [OWNER, undefined],
    ]);
  });

  it("a session's runner resumes its conversation: the reported sdkSessionId rides on the frame's session", async () => {
    const f = fixture();
    await created(f);
    f.answers.set("turns.send", () => ({ result: { turn: {}, delivery: "started", duplicate: false, seq: 1 } }));
    f.logOf(SID).entries = [entry("tn_4m8q2x7c1v9b", "turn", { input: "first", ifBusy: "queue" })];
    await f.api.drain(SID);
    expect(f.frames("api")[0]!.session).not.toHaveProperty("sdkSessionId");
    f.sql.exec("UPDATE sessions SET sdk_session_id = 'sdk-1' WHERE session_id = ?", SID);
    f.logOf(SID).entries = [entry("tn_4m8q2x7c1v9c", "turn", { input: "again", ifBusy: "queue" })];
    await f.api.drain(SID);
    expect(f.frames("api")[1]!.session).toMatchObject({ sdkSessionId: "sdk-1" });
    // The `start` frame too: the runner it brings up is the one that resumes.
    await created(f);
    await Promise.all(f.pending());
    expect(f.frames("start").at(-1)!.session).toMatchObject({ sdkSessionId: "sdk-1" });
  });

  it("a Slack thread's folder is its owner's: their Slack user's when known, else their member's, never a shared `slack-` (work 183)", async () => {
    const f = fixture();
    const at = new Date(f.now()).toISOString();
    const settings = { model: null, effort: null, mode: "auto", speed: null };
    const start = (id: string, owner: string, threadTs: string) =>
      f.api.start({
        session: {
          id, title: "A thread", status: "idle", archived: false,
          owner: { id: owner, name: "Owner", email: null },
          origin: { type: "slack", client: null, slack: { teamId: "T1", channelId: "C1", threadTs } },
          settings, metadata: {}, machine: ORG, role: null, createdAt: at, lastActiveAt: at,
        },
        settings,
        role: null,
    bot: null,
      } as never);
    await start("cs_7f3a9k2m4q8r1t6a", OWNER, "1.1");
    await start("cs_7f3a9k2m4q8r1t6b", "slack:T1:U9", "1.2");
    await Promise.all(f.pending());
    const owners = f.frames("start").map((frame) => frame.session.owner);
    expect(owners[0]).toEqual(personForMember(OWNER, { name: "Owner" }));
    expect(owners[1]).toMatchObject({ slackUserId: "U9" }); // the Slack actor's person, as before
  });

  function startThread(f: ReturnType<typeof fixture>) {
    const at = new Date(f.now()).toISOString();
    const settings = { model: null, effort: null, mode: "auto", speed: null };
    return (id: string, owner: string) =>
      f.api.start({
        session: {
          id, title: "A thread", status: "idle", archived: false,
          owner: { id: owner, name: "Owner", email: null },
          origin: { type: "slack", client: null, slack: { teamId: "T1", channelId: "C1", threadTs: "1.1" } },
          settings, metadata: {}, machine: ORG, role: null, createdAt: at, lastActiveAt: at,
        },
        settings,
        role: null,
    bot: null,
      } as never);
  }

  it("a Slack thread that gains a member keeps the folder its workspace is in, and is theirs in all else (design 029 3.2)", async () => {
    const f = fixture();
    const start = startThread(f);
    // Started before anyone knew whose it is, then adopted by a member's session.
    await start("cs_7f3a9k2m4q8r1t6a", "unknown");
    // The first start is sent before the thread is adopted: its drain is dropped once the row names the second session.
    await Promise.all(f.pending());
    await start("cs_7f3a9k2m4q8r1t6b", OWNER);
    await Promise.all(f.pending());
    const owners = f.frames("start").map((frame) => frame.session.owner);
    expect(owners.map((o) => o.dir)).toEqual(["slack-", "slack-"]);
    expect(owners[1]).toMatchObject({ userId: OWNER });
  });

  it.each(["inbox", "routing"])("drops a superseded Slack start held at %s without sending or retrying it", async (phase) => {
    const first = "cs_7f3a9k2m4q8r1t6a";
    const second = "cs_7f3a9k2m4q8r1t6b";
    let reached!: () => void;
    let resume!: () => void;
    const held = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { resume = resolve; });
    const f = fixture({
      routeSession: async (session) => {
        if (phase === "routing" && session.sessionId === first) {
          reached();
          await released;
        }
        return { session };
      },
    });
    if (phase === "inbox") {
      const log = f.logOf(first);
      const read = log.inbox.bind(log);
      log.inbox = async () => {
        reached();
        await released;
        return read();
      };
    }
    const start = startThread(f);
    await start(first, "unknown");
    await held;
    await start(second, OWNER);
    resume();
    await Promise.all(f.pending());
    expect(f.frames("start").map((frame) => frame.session.sessionId)).toEqual([second]);
    expect(f.api.owes()).toBe(false);
  });

  it("a host's error keeps its code, status and fields through the drain and the inbox", async () => {
    const f = fixture();
    await created(f);
    const turn = { id: "tn_4m8q2x7c1v9b", status: "running" };
    f.answers.set("turns.cancel", () => ({ error: { code: "turn_not_cancellable", message: "the turn is running", status: 409, retryable: false, requestId: "rq", turn } }));
    f.logOf(SID).entries = [entry("ie_0000000000000004", "cancel", { turnId: turn.id })];
    await f.api.drain(SID);
    expect(f.logOf(SID).outcomes.map((o) => o.outcome)).toEqual([{ ok: false, code: "turn_not_cancellable", message: "the turn is running", status: 409, turn }]);
  });

  it("only what spends (a turn, compact, resume) needs credits", async () => {
    const f = fixture({ admitted: false });
    await created(f);
    f.answers.set("turns.cancel", () => ({ result: {} }));
    f.logOf(SID).entries = [entry("ie_0000000000000001", "compact"), entry("ie_0000000000000002", "cancel", { turnId: "tn_4m8q2x7c1v9b" }), entry("ie_0000000000000003", "resume")];
    await f.api.drain(SID);
    expect(f.frames("api").map((frame) => frame.method)).toEqual(["turns.cancel"]);
    expect(f.logOf(SID).outcomes.map((o) => (o.outcome.ok ? "ok" : o.outcome.code))).toEqual(["insufficient_credits", "insufficient_credits", "ok"]);
  });

  it("an organization out of credits is refused before its computer is woken (no host: nothing wakes)", async () => {
    const f = fixture({ admitted: false, protocol: null, status: "asleep" });
    await created(f);
    f.logOf(SID).entries = [entry("ie_0000000000000001", "turn", { input: "hi" })];
    await f.api.drain(SID);
    await Promise.all(f.pending());
    expect(f.state.admissions).toEqual([SID]);
    expect(f.logOf(SID).outcomes).toEqual([{ id: "ie_0000000000000001", outcome: { ok: false, code: "insufficient_credits", message: "Your organization is out of credits." } }]);
    expect(f.state.wakes).toBe(0);
    expect(f.api.owes()).toBe(true); // the runner's `start` still waits for a host; it wakes nothing
  });

  it("a trial with no plan connected is refused before its computer is woken, whatever its credits", async () => {
    const f = fixture({ planRefusal: "Connect your Claude or ChatGPT plan.", protocol: null, status: "asleep" });
    await created(f);
    f.logOf(SID).entries = [entry("ie_0000000000000001", "turn", { input: "hi" })];
    await f.api.drain(SID);
    await Promise.all(f.pending());
    expect(f.logOf(SID).outcomes).toEqual([{ id: "ie_0000000000000001", outcome: { ok: false, code: "model_refused", message: "Connect your Claude or ChatGPT plan." } }]);
    expect(f.state.wakes).toBe(0);
  });

  it("refused turns leave the entries that spend nothing, and those still wake the machine", async () => {
    const f = fixture({ admitted: false, protocol: null, status: "asleep" });
    await created(f);
    f.logOf(SID).entries = [entry("ie_0000000000000001", "turn", { input: "hi" }), entry("ie_0000000000000002", "cancel", { turnId: "tn_4m8q2x7c1v9b" })];
    await f.api.drain(SID);
    await Promise.all(f.pending());
    expect(f.logOf(SID).outcomes.map((o) => [o.id, o.outcome.ok ? "ok" : o.outcome.code])).toEqual([["ie_0000000000000001", "insufficient_credits"]]);
    expect(f.logOf(SID).entries.map((e) => e.id)).toEqual(["ie_0000000000000002"]);
    expect(f.state.wakes).toBe(1);
  });

  it("billing unavailable: the turn waits, the drain stays owed, and nothing wakes", async () => {
    const f = fixture({ admitted: "throws", protocol: null, status: "asleep" });
    await created(f);
    f.logOf(SID).entries = [entry("ie_0000000000000001", "turn", { input: "hi" })];
    await f.api.drain(SID);
    await Promise.all(f.pending());
    expect(f.logOf(SID).outcomes).toEqual([]);
    expect(f.logOf(SID).entries).toHaveLength(1);
    expect(f.state.wakes).toBe(0);
    expect(owed.has(f.store, `drain:${SID}`)).toBe(true);
  });

  it("an admitted turn with no host wakes the machine; admission is asked once per drain", async () => {
    const f = fixture({ protocol: null, status: "asleep" });
    await created(f);
    f.logOf(SID).entries = [entry("ie_0000000000000001", "turn", { input: "hi" }), entry("ie_0000000000000002", "compact")];
    await f.api.drain(SID);
    await Promise.all(f.pending());
    expect(f.state.admissions).toEqual([SID]);
    expect(f.state.wakes).toBe(1);
    expect(f.logOf(SID).outcomes).toEqual([]);
  });

  it("the Computer's other owed calls share the outbox: sent through its own sender, and never taken for a drain", async () => {
    const f = fixture({ protocol: null });
    owed.add(f.store, { group: "slack-billing", key: "billing:admitted", call: "billing", body: { kind: "admitted" } });
    expect(f.api.owes()).toBe(false);
    await f.api.wakeFailed();
    expect(owed.groups(f.store)).toEqual(["slack-billing"]);
    await f.api.runOwed("slack-billing");
    expect(f.state.otherOwed).toEqual([["billing", { kind: "admitted" }]]);
    expect(owed.groups(f.store)).toEqual([]);
  });

  it("a host that disconnects mid-drain leaves the entry waiting and the drain owed here, the machine woken", async () => {
    const f = fixture();
    await created(f);
    f.logOf(SID).entries = [entry("ie_0000000000000001", "suspend")];
    const pending = f.api.drain(SID);
    await new Promise((resolve) => setTimeout(resolve, 0));
    f.api.onHostClosed();
    await pending;
    expect(f.logOf(SID).entries).toHaveLength(1);
    expect(f.logOf(SID).outcomes).toEqual([]);
    expect(f.api.owes()).toBe(true);
    expect(f.store.exec("SELECT grp, tries FROM _owed")).toEqual([{ grp: SID, tries: 1 }]);
  });

  it("one path, one owner: a drain held for the host replaces none and doubles none; hello delivers it once", async () => {
    const f = fixture();
    await created(f);
    f.answers.set("sessions.suspend", () => ({ result: {} }));
    f.state.protocol = null;
    f.logOf(SID).entries = [entry("ie_0000000000000001", "suspend")];
    await f.api.drain(SID);
    await f.api.drain(SID);
    expect(f.store.exec("SELECT grp FROM _owed")).toEqual([{ grp: SID }]);
    expect(f.settings.get("drainOwed")).toBeUndefined();
    f.state.protocol = 6;
    f.api.onHello([]);
    await Promise.all(f.pending());
    expect(f.frames("api").map((frame) => frame.idempotencyKey)).toEqual(["ie_0000000000000001"]);
    expect(owed.groups(f.store)).toEqual([]);
  });
});

describe("the drain's alert events (no-host, dark dispatch, held writes)", () => {
  const sent = async (f: ReturnType<typeof fixture>, events: Record<string, any>[], n: number) => {
    for (let i = 0; i < 300 && events.length < n; i++) {
      await Promise.all(f.pending());
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return events;
  };

  it("sends dispatch.parked while there is no host, then dispatch.sent and dispatch.replied per entry", async () => {
    const events: Record<string, any>[] = [];
    const f = fixture({ events });
    await created(f);
    f.answers.set("sessions.suspend", () => ({ result: {} }));
    f.answers.set("turns.cancel", () => ({ error: { code: "turn_not_cancellable", message: "no", status: 409, retryable: false } }));
    // A Slack thread's row: its origin and the thread's address. Its runner key is not the session's id.
    f.sql.exec("UPDATE sessions SET runner_key = 'T1:C1:1.1', origin_type = 'slack', channel_id = 'C1', thread_ts = '1.1' WHERE session_id = ?", SID);
    // The start's drain is still in flight (it read an empty inbox) when the host goes and this drain is owed:
    // its re-owe must not push this one out, so the entries are reported parked now, not at the next hello.
    f.state.protocol = null;
    f.logOf(SID).entries = [entry("ie_0000000000000001", "suspend"), entry("ie_0000000000000002", "cancel", { turnId: "tn_4m8q2x7c1v9b" })];
    await f.api.drain(SID);
    f.state.protocol = 6;
    f.api.onHello([]);
    await sent(f, events, 6);
    const of = (name: string) => events.filter((e) => e.event_name === name);
    // The no-host rule's two sides, keyed by the inbox entry.
    expect(of("dispatch.parked").map((e) => e.dispatch_id)).toEqual(["ie_0000000000000001", "ie_0000000000000002"]);
    // Every one names the session by its id, and says it is a Slack thread's.
    for (const e of events) expect(e).toMatchObject({ org_id: ORG, session_key: SID, surface: "slack", service_name: "gateway" });
    expect(of("dispatch.sent").map((e) => [e.dispatch_id, JSON.parse(e.data).method, JSON.parse(e.data).session_kind, JSON.parse(e.data).via])).toEqual([
      ["ie_0000000000000001", "sessions.suspend", "thread", "opc"],
      ["ie_0000000000000002", "turns.cancel", "thread", "opc"],
    ]);
    expect(of("dispatch.replied").map((e) => [e.dispatch_id, e.outcome])).toEqual([
      ["ie_0000000000000001", "completed"],
      ["ie_0000000000000002", "failed"],
    ]);
    expect(JSON.parse(of("dispatch.replied")[1]!.data)).toMatchObject({ code: "turn_not_cancellable" });
  });

  it("a trial with no plan connected: its settings wait unreported and wake nothing, then go once a plan brings a host", async () => {
    const events: Record<string, any>[] = [];
    const options: Parameters<typeof fixture>[0] = { events, planRefusal: "Connect your Claude or ChatGPT plan.", protocol: null, status: "asleep" };
    const f = fixture(options);
    await created(f);
    f.answers.set("sessions.update", () => ({ result: {} }));
    f.logOf(SID).entries = [entry("ie_0000000000000001", "settings", { title: "Renamed" })];
    const before = Date.now();
    await f.api.drain(SID);
    await f.api.drain(SID);
    await Promise.all(f.pending());
    expect(f.state.wakes).toBe(0);
    expect(events.filter((e) => e.event_name === "dispatch.parked")).toEqual([]);
    expect(f.logOf(SID).entries).toHaveLength(1);
    const [row] = f.store.exec<{ at: number }>("SELECT at FROM _owed WHERE key = ?", `drain:${SID}`);
    expect(row!.at).toBeGreaterThanOrEqual(before + PLAN_AWAITED_MS);
    // A plan is connected: the computer it brings says hello, and the update goes.
    options.planRefusal = undefined;
    f.state.protocol = 6;
    f.api.onHello([]);
    await sent(f, events, 2);
    expect(f.frames("api").map((frame) => [frame.idempotencyKey, frame.method])).toEqual([["ie_0000000000000001", "sessions.update"]]);
    expect(events.filter((e) => e.event_name === "dispatch.parked")).toEqual([]);
  });

  it.each([
    ["refused", "Connect your Claude or ChatGPT plan."],
    ["not refused", undefined],
  ])("a host that says hello while billing is asked (%s): the entry goes now, not at the backstop", async (_name, refusal) => {
    const events: Record<string, any>[] = [];
    let answer!: (refusal: string | undefined) => void;
    const asked = new Promise<string | undefined>((resolve) => (answer = resolve));
    let asking!: () => void;
    const askedYet = new Promise<void>((resolve) => (asking = resolve));
    const f = fixture({ events, protocol: null, status: "asleep", planRefusal: () => (asking(), asked) });
    await created(f);
    f.answers.set("sessions.update", () => ({ result: {} }));
    f.logOf(SID).entries = [entry("ie_0000000000000001", "settings", { title: "Renamed" })];
    const draining = f.api.drain(SID);
    await askedYet;
    f.state.protocol = 6;
    f.api.onHello([]);
    answer(refusal);
    await draining;
    await sent(f, events, 2);
    expect(f.frames("api").map((frame) => [frame.idempotencyKey, frame.method])).toEqual([["ie_0000000000000001", "sessions.update"]]);
    expect(events.filter((e) => e.event_name === "dispatch.parked")).toEqual([]);
    expect(owed.has(f.store, `drain:${SID}`)).toBe(false);
  });

  it("billing that cannot say whether the plan refuses: the entries are parked and wake the machine as ever", async () => {
    const events: Record<string, any>[] = [];
    const f = fixture({ events, planRefusal: "throws", protocol: null, status: "asleep" });
    await created(f);
    f.logOf(SID).entries = [entry("ie_0000000000000001", "settings", { title: "Renamed" })];
    await f.api.drain(SID);
    await sent(f, events, 1);
    expect(events.filter((e) => e.event_name === "dispatch.parked").map((e) => e.dispatch_id)).toEqual(["ie_0000000000000001"]);
    expect(f.state.wakes).toBe(1);
  });
});

describe("recovery: a lost writer", () => {
  it("host connected, runner stopped mid-turn and the log silent 60 s: recovered, and the host told at once", async () => {
    const f = fixture();
    await created(f);
    await f.api.journal(SID, 1, [event(1)]);
    f.sql.exec("UPDATE sessions SET active_turn_id = 'tn_4m8q2x7c1v9b', status = 'stopped' WHERE session_id = ?", SID);
    await f.api.recoverTick();
    expect(f.logOf(SID).recovered).toHaveLength(0);
    f.advance(RECOVER_AFTER_MS + 1);
    await f.api.recoverTick();
    expect(f.logOf(SID).recovered).toHaveLength(1);
    // The new epoch and its tail (the recovery's events), seqs continuing at ack + 1; no api call.
    const sent = f.frames("epoch");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ sessionId: SID, epoch: 2, startSeq: 2, lastSeq: 3 });
    expect(sent[0]!.tail.map((e) => e.seq)).toEqual([2, 3]);
    expect(f.frames("api")).toHaveLength(0);
    // The host truncates at startSeq, appends the tail and writes on at lastSeq + 1 under the new epoch.
    await f.api.journal(SID, 2, [event(4)]);
    expect(f.frames("journal-ack").at(-1)).toEqual({ t: "journal-ack", sessionId: SID, epoch: 2, seq: 4 });
  });

  it("a host away for however long loses no turn: it comes back with its runner, and the log goes on under the same epoch", async () => {
    const f = fixture();
    await created(f);
    await f.api.journal(SID, 1, [event(1)]);
    f.sql.exec("UPDATE sessions SET active_turn_id = 'tn_4m8q2x7c1v9b', status = 'busy' WHERE session_id = ?", SID);
    const protocol = f.state.protocol;
    f.state.protocol = null;
    f.api.onHostClosed();
    f.advance(10 * RECOVER_AFTER_MS); // 2026-12-27: 89 s on a loaded machine cost 14 live runners
    await f.api.recoverTick(); // one left due from before
    expect(f.logOf(SID).recovered).toHaveLength(0);
    f.state.protocol = protocol;
    f.api.onHello([{ sessionId: SID, epoch: 1, lastSeq: 1, startSeq: 1 }]);
    await Promise.all(f.pending());
    f.advance(RECOVER_AFTER_MS + 1);
    await f.api.recoverTick();
    expect(f.logOf(SID).recovered).toHaveLength(0);
    expect(f.frames("epoch")).toHaveLength(0);
    await f.api.journal(SID, 1, [event(2)]);
    expect(f.frames("journal-ack").at(-1)).toEqual({ t: "journal-ack", sessionId: SID, epoch: 1, seq: 2 });
  });

  it("a machine that is gone takes its turns with it: recovered at once, whether the host closed before or after", async () => {
    for (const closedFirst of [true, false]) {
      const f = fixture();
      await created(f);
      await f.api.journal(SID, 1, [event(1)]);
      f.sql.exec("UPDATE sessions SET active_turn_id = 'tn_4m8q2x7c1v9b', status = 'busy' WHERE session_id = ?", SID);
      f.state.protocol = null;
      if (closedFirst) {
        f.api.onHostClosed();
        f.api.lostWithMachine();
      }
      expect(f.recovers).toEqual([]);
      f.state.machineGone = true;
      if (closedFirst) f.api.lostWithMachine();
      else f.api.onHostClosed();
      expect(f.recovers).toEqual([f.now()]);
      await f.api.recoverTick();
      expect(f.logOf(SID).recovered).toHaveLength(1);
    }
  });

  it("epoch goes before any other frame carrying the new epoch", async () => {
    const f = fixture();
    await created(f);
    await f.api.journal(SID, 1, [event(1)]);
    f.sql.exec("UPDATE sessions SET active_turn_id = 'tn_4m8q2x7c1v9b', status = 'stopped' WHERE session_id = ?", SID);
    f.advance(RECOVER_AFTER_MS + 1);
    f.answers.set("turns.send", () => ({ result: { turn: {}, delivery: "started", duplicate: false, seq: 4 } }));
    await Promise.all([
      f.api.recoverTick(),
      ((f.logOf(SID).entries = [entry("tn_4m8q2x7c1v9b", "turn", { input: "go on" })]), f.api.drain(SID)),
    ]);
    const firstAtTwo = f.sent.findIndex((x) => "epoch" in x && (x as { epoch: number }).epoch === 2);
    expect(f.sent[firstAtTwo]!.t).toBe("epoch");
  });

  it("an empty journal batch under an older epoch asks for epoch (rate-limited); at the row's epoch it is nothing (calvin 424bd40)", async () => {
    const f = fixture();
    await created(f);
    Object.assign(f.logOf(SID), { epoch: 2, ack: 0, epochStartSeq: 1 });
    f.sent.length = 0;
    await f.api.journal(SID, 2, []);
    await Promise.all(f.pending());
    expect(f.frames("epoch")).toHaveLength(0);
    await f.api.journal(SID, 1, []);
    await f.api.journal(SID, 1, []);
    await Promise.all(f.pending());
    expect(f.frames("epoch")).toMatchObject([{ sessionId: SID, epoch: 2 }]);
    expect(f.logOf(SID).appends).toHaveLength(0);
    f.advance(10_000);
    await f.api.journal(SID, 1, []);
    await Promise.all(f.pending());
    expect(f.frames("epoch")).toHaveLength(2);
  });

  it("hello: a journal at the log's epoch but short of its stored events (or torn, epoch 0) hears epoch (calvin r2 P1-2)", async () => {
    const f = fixture();
    await created(f);
    await created(f, "cs_2222222222222222");
    await created(f, "cs_3333333333333333");
    for (const sid of [SID, "cs_2222222222222222", "cs_3333333333333333"]) {
      Object.assign(f.logOf(sid), { epoch: 2, ack: 6, epochStartSeq: 4 });
    }
    f.sent.length = 0;
    f.api.onHello([
      { sessionId: SID, epoch: 2, lastSeq: 5, startSeq: 4 }, // lacks seq 6
      { sessionId: "cs_2222222222222222", epoch: 2, lastSeq: 9, startSeq: 4 }, // ahead (unacked): nothing
      { sessionId: "cs_3333333333333333", epoch: 0, lastSeq: 5 }, // torn before its epoch line
    ]);
    await Promise.all(f.pending());
    expect(f.frames("epoch").map((e) => [e.sessionId, e.epoch, e.startSeq, e.lastSeq])).toEqual([
      [SID, 2, 4, 6],
      ["cs_3333333333333333", 2, 4, 6],
    ]);
  });

  it("a drain waits for an in-flight epoch send and carries the new epoch after it", async () => {
    const f = fixture();
    await created(f);
    f.logOf(SID).epoch = 2;
    f.logOf(SID).delay = 5;
    f.answers.set("turns.send", () => ({ result: { turn: {}, delivery: "started", duplicate: false, seq: 1 } }));
    f.api.onHello([{ sessionId: SID, epoch: 0, lastSeq: 0 }]);
    f.sent.length = 0;
    f.logOf(SID).entries = [entry("tn_4m8q2x7c1v9b", "turn", { input: "hi" })];
    await f.api.drain(SID);
    expect(f.sent.map((x) => x.t).filter((t) => t === "epoch" || t === "api")).toEqual(["epoch", "api"]);
    expect(f.frames("api")[0]).toMatchObject({ epoch: 2 });
  });
});

describe("hello and tickets", () => {

  it("tickets: API keys only, project keys refused, 60 a minute", async () => {
    const key = { id: "key_1", hash: "a".repeat(64), name: "laptop", kind: "user" as const, scopes: ["sessions:read"], expiresAt: null, createdAt: null };
    const f = fixture({ ticketKey: true });
    expect(await f.api.handle(caller(), { op: "ticket", body: {} })).toMatchObject({ status: 403, error: { reason: "api_key_required" } });
    expect(await f.api.handle(caller(OWNER, { apiKey: { ...key, kind: "project" } }), { op: "ticket", body: {} })).toMatchObject({ status: 403, error: { reason: "project_key" } });
    const ok = await f.api.handle(caller(OWNER, { apiKey: key }), { op: "ticket", body: { client: "browser" } });
    expect(ok).toMatchObject({ status: 200, body: { ticket: { url: "wss://wire.opencomputer.dev/v1", expiresInMs: 600_000 } } });
    for (let i = 0; i < 59; i++) await f.api.handle(caller(OWNER, { apiKey: key }), { op: "ticket", body: { client: "browser" } });
    expect(await f.api.handle(caller(OWNER, { apiKey: key }), { op: "ticket", body: { client: "browser" } })).toMatchObject({ status: 429, error: { code: "rate_limited" } });
  });

  it("an agent's key mints no ticket and never reaches the wire", async () => {
    const key = { id: "key_agent", hash: "b".repeat(64), name: "Computer session", kind: "user" as const, scopes: ["sessions:read", "sessions:write"], expiresAt: null, createdAt: null };
    const f = fixture({ ticketKey: true });
    const agent = (): ApiRequest => {
      const c = caller(SID, { apiKey: key });
      return { ...c, principal: { ...c.principal, kind: "agent", via: "agent", audiences: [], session: SID } };
    };
    expect(await f.api.handle(agent(), { op: "ticket", body: {} })).toMatchObject({ status: 403, error: { reason: "agent_key" } });
    await f.api.handle(agent(), { op: "me" });
    // The wire authorizes by a key's record; an agent's key has none, so it cannot be used there directly either.
    expect([...f.sql.exec("SELECT key_id FROM wire_keys")]).toEqual([]);
  });

  it("/me names the wire and the credential", async () => {
    const f = fixture({ wireUrl: "wss://wire.example/v1" });
    const me = await f.api.handle(caller(), { op: "me" });
    expect(me.body).toMatchObject({ person: { id: OWNER }, credential: { kind: "login" }, computer: { status: "ready", wireUrl: "wss://wire.example/v1" }, defaults: { model: "claude-opus-5-5" } });
  });

  it("/me names no wire where WIRE_PUBLIC_URL is not set, rather than another deployment's", async () => {
    const me = await fixture().api.handle(caller(), { op: "me" });
    expect(me.body).toMatchObject({ computer: { status: "ready", wireUrl: null } });
  });
});

describe("api-http", () => {
  it("routes", () => {
    expect(matchApiRoute("POST", `/sessions/${SID}/asks/ak_7c1v9b4m8q2x/answer`)).toEqual({ op: "asks.answer", sessionId: SID, sub: "ak_7c1v9b4m8q2x" });
    expect(matchApiRoute("POST", `/sessions/${SID}/subagents/sa_000000000001/stop`)).toEqual({ op: "subagents.stop", sessionId: SID, sub: "sa_000000000001" });
    expect(matchApiRoute("GET", "/me")).toEqual({ op: "me" });
    expect(matchApiRoute("GET", "/capabilities")).toEqual({ op: "capabilities" });
    expect(matchApiRoute("DELETE", `/sessions/${SID}`)).toBeNull();
  });

  it("an answer's mode: calvin's plan-exit set, only with allow", () => {
    const route = { op: "asks.answer", sessionId: SID, sub: "ak_7c1v9b4m8q2x" };
    expect(writeParams(route, { decision: "allow", mode: "acceptEdits" })).toEqual({ value: { askId: "ak_7c1v9b4m8q2x", answer: { decision: "allow", mode: "acceptEdits" } } });
    expect(writeParams(route, { decision: "allow", mode: "auto" })).toMatchObject({ value: { answer: { mode: "auto" } } });
    for (const body of [
      { decision: "deny", mode: "acceptEdits" },
      { decision: "allow", mode: "plan" },
      { decision: "always", mode: "acceptEdits" },
      { decision: "always", mode: "yolo" },
    ]) {
      expect(writeParams(route, body)).toMatchObject({ code: "invalid_answer", field: "mode" });
    }
  });

  it("refuses unknown write fields", () => {
    expect(writeParams({ op: "turns.send", sessionId: SID }, { input: "x", colour: 1 })).toMatchObject({ field: "colour" });
    expect(writeParams({ op: "turns.send", sessionId: SID }, { input: "x", ifBusy: "now" })).toMatchObject({ field: "ifBusy" });
    expect(writeParams({ op: "sessions.compact", sessionId: SID }, { instructions: "short" })).toEqual({ value: { instructions: "short" } });
  });
});

describe("telemetry hooks (work 084 instrumentation): one event per unit of work", () => {
  function recorded() {
    const events: Array<Record<string, any>> = [];
    const telemetry = new ApiTelemetry({
      emit: (write) => {
        const t = createTelemetry({ service: "gateway", version: "test", region: "test", send: (b) => void events.push(...b.events) });
        write(t);
        expect(t.dropped.invalid ?? 0).toBe(0);
        void t.flush();
      },
      surfaceOf: () => "cli",
    });
    return { telemetry, events, names: () => events.filter((e) => e.event_name !== "telemetry.dropped").map((e) => e.event_name as string) };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("a journal batch is one sessionlog.append, never one per event; a gap is one gap_4010", async () => {
    const r = recorded();
    const f = fixture({ telemetry: r.telemetry });
    await created(f);
    await f.api.journal(SID, 1, Array.from({ length: 40 }, (_, i) => event(i + 1)));
    await f.api.journal(SID, 1, [event(42)]);
    await tick();
    // The gap's 4010 is reported as it closes the socket, before its batch's append event.
    expect(r.names()).toEqual(["sessionlog.append", "sessionlog.recovery", "sessionlog.append"]);
    expect(r.events[0]!.data).toMatchObject({ events: 40 });
    expect(r.events[0]!.data).toHaveProperty("do_ack_ms");
    expect(r.events[0]!.data).toHaveProperty("do_pre_ms");
    expect(r.events[1]!.data).toMatchObject({ kind: "gap_4010", epoch: 1 });
    expect(r.events[2]).toMatchObject({ outcome: "failed", error_code: "gap" });
  });

  it("sessionlog.append says how many other sessions of the Computer had an append out when it was sent", async () => {
    const r = recorded();
    const f = fixture({ telemetry: r.telemetry });
    const OTHER = "cs_2222222222222222";
    await created(f);
    await created(f, OTHER);
    f.logOf(OTHER).hold = true;
    const other = Promise.all([f.api.journal(OTHER, 1, [event(1)]), f.api.journal(OTHER, 1, [event(2)])]);
    await vi.waitFor(() => expect(f.logOf(OTHER).held.size).toBe(2));
    // Two appends of one other session are one session out; its own are not counted.
    await f.api.journal(SID, 1, [event(1)]);
    for (const release of f.logOf(OTHER).held.values()) release();
    await other;
    await f.api.journal(SID, 1, [event(2)]);
    await tick();
    const appends = r.events.filter((e) => e.event_name === "sessionlog.append");
    const of = (id: string) => appends.filter((e) => e.session_key === id).map((e) => e.data.do_sessions_out);
    expect(of(OTHER)).toEqual([0, 0]);
    expect(of(SID)).toEqual([1, 0]);
  });

  it("prepare asks a running machine for the caller's clones, and says what became of it on prepare.asked", async () => {
    const r = recorded();
    const ask = async (options: Parameters<typeof fixture>[0], by = caller()) => {
      const f = fixture({ telemetry: r.telemetry, ...options });
      const reply = await f.api.handle(by, { op: "prepare" });
      expect(reply.status).toBe(202);
      await tick();
      return { ...(reply.body as object), result: r.events.filter((e) => e.event_name === "prepare.asked").at(-1)!.data.result, aheads: f.state.aheads, frames: f.frames("refresh-clones") };
    };
    const c = caller();
    const agent: ApiRequest = { ...c, principal: { ...c.principal, kind: "agent", via: "agent", audiences: [], session: SID } };
    expect(await ask({})).toEqual({ computer: "up", result: "asked", aheads: 1, frames: [{ t: "refresh-clones", person: personForMember(OWNER).dir }] });
    expect(await ask({ protocol: null })).toEqual({ computer: "up", result: "starting", aheads: 1, frames: [] });
    for (const ahead of ["waking", "asleep", "not_set_up"] as const) expect(await ask({ protocol: null, ahead })).toEqual({ computer: ahead, result: ahead, aheads: 1, frames: [] });
    expect(await ask({}, agent)).toEqual({ computer: null, result: "not_member", aheads: 0, frames: [] });
  });

  it("who typed while the machine woke is told to its host at hello, once, and not when that is long ago", async () => {
    const f = fixture({ protocol: null, ahead: "waking" });
    await f.api.handle(caller(), { op: "prepare" });
    await f.api.handle(caller(), { op: "prepare" });
    f.state.protocol = 6;
    f.api.onHello();
    f.api.onHello();
    expect(f.frames("refresh-clones")).toEqual([{ t: "refresh-clones", person: personForMember(OWNER).dir }]);
    f.state.protocol = null;
    await f.api.handle(caller(), { op: "prepare" });
    f.advance(PREPARE_WAITS_MS);
    f.state.protocol = 6;
    f.api.onHello();
    expect(f.frames("refresh-clones")).toHaveLength(1);
  });

  it("a ticket is one ticket.minted", async () => {
    const r = recorded();
    const f = fixture({ telemetry: r.telemetry, ticketKey: true });
    await created(f);
    await f.api.handle(caller(), { op: "ticket", body: {} });
    await tick();
    expect(r.events.filter((e) => e.event_name === "ticket.minted").map((e) => e.data.result)).toEqual(["api_key_required"]);
  });
});
