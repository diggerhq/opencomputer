import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import type { DeliveredOutcome, InboxEntry } from "../src/actors/session-log/contract.js";
import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { storageNames } from "../src/actors/computer/session-drain.js";
import { RECOVER_MS } from "../src/actors/computer/alarm-claims.js";
import { sessionIdFor } from "../src/ids/slack-ids.js";
import { BotRepositories } from "../src/actors/computer/held-for-org/bot-repositories.js";
import { botPermissions } from "../src/actors/computer/held-for-org/bot-tokens.js";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";
import { linkSlack } from "./fixtures/computer-link.js";

/** A token expiry an hour from now: a fixed date passes, and every token is then minted anew. */
const inAnHour = () => new Date(Date.now() + 60 * 60_000).toISOString();

/**
 * Tracks and threads, the Computer actor (spec 36.3, 40.2, 40.5): `start` and `drain` against a fake
 * SessionLog and a fake host on protocol 6, deltas to a fake Live.
 * Each test has its own organization.
 */

const ORIGIN = "https://managedagents.test";
const KEY = "test-computer-host-token-key";

type Stub = DurableObjectStub<ComputerDurableObject>;
const computers = () => (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS;
const inside = <T,>(stub: Stub, fn: (instance: any, state: DurableObjectState) => T) => runInDurableObject(stub, fn as never) as Promise<T>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 150; i += 1) {
    const value = await read();
    if (done(value)) return value;
    await sleep(20);
  }
  throw new Error(`${what} not reached`);
}

interface Fakes {
  entries: InboxEntry[];
  delivered: { id: string; outcome: DeliveredOutcome }[];
  published: { stream: string; frame: any }[];
  admitted: boolean;
  refused: boolean;
  /** Billing's answer beyond `admitted`: a refusal's plan and halt reason, an admission's warning. */
  onPro: boolean;
  haltReason: string | null;
  warning: { reason: string; since: number | null } | null;
  /** What Slack was owed (`billing`), and what it answers. */
  billing: any[];
  told: "shown" | "known" | "missed";
  events: [string, unknown][];
  wakes: number;
}

/** An organization's Computer with fake actors around it; no host yet. */
async function computer(org: string): Promise<{ stub: Stub; fakes: Fakes }> {
  const stub = computers().getByName(org);
  await linkSlack(stub, org, { teamId: `T${org}`, teamName: "Tracks", botUserId: "UBOT", botToken: "xoxb-tracks-token" });
  const fakes: Fakes = { entries: [], delivered: [], published: [], admitted: true, refused: false, onPro: false, haltReason: null, warning: null, billing: [], told: "shown", events: [], wakes: 0 };
  await inside(stub, (instance) => {
    const log = {
      inbox: async () => ({ entries: fakes.entries.slice(), epoch: 3, lastSeq: 7 }),
      delivered: async (id: string, outcome: DeliveredOutcome) => {
        fakes.delivered.push({ id, outcome });
        fakes.entries = fakes.entries.filter((entry) => entry.id !== id);
      },
      epochTail: async () => null,
    };
    instance.actors.log = () => log;
    instance.actors.live = () => ({ publish: async (stream: string, frame: unknown) => (fakes.published.push({ stream, frame }), { head: "1" }) });
    instance.actors.org = () => ({ forHost: async () => ({ sessions: [], admins: [], knowledge: null }), acceptMachine: async () => ({ accepted: true }) });
    instance.actors.slack = () => ({
      forHost: async () => ({ people: [], slack: null }),
      import: async () => undefined,
      billing: async (n: unknown) => (fakes.billing.push(n), fakes.told),
    });
    instance.admission = async () =>
      fakes.admitted ? { deliver: true, ...(fakes.warning ? { warning: fakes.warning } : {}) } : { deliver: false, onPro: fakes.onPro, haltReason: fakes.haltReason };
    instance.wakeForApi = async () => void fakes.wakes++;
    // The billing funnel's events, as emitted (calvin_events is off in tests).
    const within = instance.telemetry.within.bind(instance.telemetry);
    instance.telemetry.within = (t: unknown, fn: (t: any) => Promise<unknown>) =>
      within(t, (gt: any) => {
        const emit = gt.emit.bind(gt);
        gt.emit = (name: string, fields: unknown) => (name.startsWith("billing.") && fakes.events.push([name, fields]), emit(name, fields));
        return fn(gt);
      });
    instance.wiredRoute = instance.api.deps.routeSession;
    instance.api.deps.routeSession = async (session: unknown) =>
      fakes.refused
        ? { session, refused: true, error: { code: "model_unavailable", message: "No subscription.", status: 409, retryable: false } }
        : { session, model: { mode: "managed" } };
  });
  return { stub, fakes };
}

/** A fake host: says hello at `protocol`, collects frames, answers each `api` frame. */
async function host(org: string, protocol = 6, answer: (frame: any) => Record<string, unknown> = (frame) => ({ result: { accepted: frame.idempotencyKey } }), features?: string[]): Promise<{ frames: any[]; socket: WebSocket; closed: Promise<number> }> {
  const upgraded = await SELF.fetch(`${ORIGIN}/v1/computer/host?organizationId=${org}`, {
    headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken(KEY, org)}` },
  });
  const socket = upgraded.webSocket!;
  socket.accept();
  const frames: any[] = [];
  const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data));
    frames.push(frame);
    if (frame.t === "api") socket.send(JSON.stringify({ t: "api-result", id: frame.id, ...answer(frame) }));
    if (frame.t === "start") socket.send(JSON.stringify({ t: "started", id: frame.id, sessionId: frame.session.sessionId, status: "idle" }));
  });
  socket.send(JSON.stringify({ t: "hello", protocol, hostId: org, version: "test", sessions: [], ...(features ? { features } : {}) }));
  if (protocol >= 6) await until(() => frames, (all) => all.some((frame) => frame.t === "welcome"), "welcome");
  return { frames, socket, closed };
}

function spec(org: string, id: string, role: unknown = null) {
  const now = new Date().toISOString();
  return {
    session: {
      id,
      title: "A thread",
      status: "idle",
      archived: false,
      owner: { id: "usr_01hzy3v8k2m4n6p8q0r2s4t6v8", name: "Ada", email: "ada@example.com" },
      origin: { type: "api", client: null, slack: null },
      settings: { model: null, effort: null, mode: "auto", speed: null },
      metadata: {},
      machine: org,
      role: null,
      createdAt: now,
      lastActiveAt: now,
    },
    settings: { model: null, effort: null, mode: "auto", speed: null },
    role,
    bot: null,
  } as never;
}

const entry = (id: string, kind: InboxEntry["kind"] = "turn", body: unknown = { input: "go", turnId: `turn_${id}` }): InboxEntry => ({
  id,
  kind,
  body,
  by: "user:usr_01hzy3v8k2m4n6p8q0r2s4t6v8",
  actor: { subject: "usr_01hzy3v8k2m4n6p8q0r2s4t6v8", kind: "member", via: "api", admin: false },
  trace: "req_1",
  at: Date.now(),
  surfaceId: null,
});

const SESSION = (n: number) => `cs_${String(n).padStart(26, "0")}`;

/** A session started from a Slack thread of the organization's workspace (`T<org>`, as computer() links it). */
function slackSpec(org: string, id: string) {
  const start = spec(org, id) as any;
  start.session.owner = { id: `slack:T${org}:U1`, name: "Ada", email: null };
  start.session.origin = { type: "slack", client: null, slack: { teamId: `T${org}`, channelId: "C1", channelName: null, threadTs: "1.2", url: "https://slack.test/t" } };
  return start as never;
}

describe("the Computer actor of tracks and threads", () => {
  it("closes a host on protocol 5 with 4426", async () => {
    await computer("tt-old-host");
    const { closed, frames } = await host("tt-old-host", 5);
    expect(await closed).toBe(4426);
    expect(frames.some((frame) => frame.t === "welcome")).toBe(false);
  });

  it("judges the sockets that hibernated through a deploy as it wakes", async () => {
    const wakes = async (org: string, attachment?: Record<string, unknown>) => {
      const { stub } = await computer(org);
      const { closed } = await host(org);
      await inside(stub, (instance, state) => {
        if (attachment) state.getWebSockets().forEach((ws) => ws.serializeAttachment(attachment));
        // What waking does; a real eviction waits 15 s for this object's calls to drain.
        new instance.constructor(state, instance.env);
      });
      const open = await inside(stub, (_i, state) => state.getWebSockets().some((ws) => ws.readyState === WebSocket.OPEN));
      return open ? "open" : closed;
    };
    expect(await wakes("tt-woke-old", { welcomed: true, protocol: 5, hostProtocol: 5 })).toBe(4426);
    // Nothing says what it speaks: asked to say hello again, not to update.
    expect(await wakes("tt-woke-unknown", { welcomed: true })).toBe(4011);
    // An earlier build agreed on the minimum with it: the host speaks at least that.
    expect(await wakes("tt-woke-agreed", { welcomed: true, protocol: 6 })).toBe("open");
    expect(await wakes("tt-woke-minimum")).toBe("open");
  });

  it("sends nothing to a socket that has not said hello, and takes nothing but a hello from it", async () => {
    const org = "tt-unsaid";
    const { stub } = await computer(org);
    const upgraded = await SELF.fetch(`${ORIGIN}/v1/computer/host?organizationId=${org}`, { headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken(KEY, org)}` } });
    const socket = upgraded.webSocket!;
    socket.accept();
    await stub.start(spec(org, SESSION(1)));
    const status = await inside(stub, async (instance, state) => {
      expect(instance.send({ t: "people", people: [] })).toBe(false);
      const report = { t: "session", report: { key: SESSION(1), sessionId: SESSION(1), status: "busy" } };
      await instance.webSocketMessage(state.getWebSockets()[0], JSON.stringify(report));
      expect(instance.api.row(SESSION(1)).status).not.toBe("busy");
      // The same report once it has said hello.
      state.getWebSockets()[0]!.serializeAttachment({ welcomed: true, hostProtocol: 6 });
      await instance.webSocketMessage(state.getWebSockets()[0], JSON.stringify(report));
      return instance.api.row(SESSION(1)).status;
    });
    expect(status).toBe("busy");
    socket.close();
  });

  it("fills sessions.session_id where it is null, keeps every id there is, and makes it NOT NULL", async () => {
    const { stub } = await computer("tt-ids");
    await stub.start(spec("tt-ids", SESSION(1)));
    const rows = (state: DurableObjectState) => [...state.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM sessions ORDER BY runner_key")];
    const [kept, nulled, random, own, clash] = ["T1:C1:1.1", "T1:C1:1.2", "T1:C1:1.3", "cs_0000000000000001", "cs_0000000000000002"] as const;
    const before = await inside(stub, async (_i, state) => {
      const { sql } = state.storage;
      // The table as it was: session_id nullable.
      const ddl = [...sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")][0]!.sql;
      const old = ddl.replace(/session_id TEXT NOT NULL/, "session_id TEXT").replace(/^CREATE TABLE "?sessions"?/, "CREATE TABLE sessions_old");
      expect(old).not.toBe(ddl);
      sql.exec(`${old}; INSERT INTO sessions_old SELECT * FROM sessions; DROP TABLE sessions; ALTER TABLE sessions_old RENAME TO sessions;`);
      for (const [key, id] of [[kept, await sessionIdFor(kept)], [nulled, null], [random, "cs_randomrandomrand"], [own, null], [clash, null], ["T1:C1:1.5", clash]]) {
        sql.exec("INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, created_at, updated_at) VALUES (?, ?, 'T1', 'C1', '1', 'Old', 1, 2)", key, id);
      }
      return rows(state);
    });
    await evictDurableObject(stub);
    const after = await inside(stub, (_i, state) => rows(state));
    const id = (key: string) => after.find((row) => row.runner_key === key)!.session_id;
    // Nothing says which session it is: a new id, not one made from the Slack key.
    expect(id(nulled)).toMatch(/^cs_/);
    expect(id(nulled)).not.toBe(await sessionIdFor(nulled));
    expect(id(own)).toBe(own);
    expect(id(random)).toBe("cs_randomrandomrand");
    // Its key is another row's id: a new one, so no row is lost.
    expect(id(clash)).toMatch(/^cs_/);
    expect(new Set(after.map((row) => row.session_id)).size).toBe(after.length);
    // Nothing else changed, but that each row now names its files and the folder they are in.
    expect(after).toEqual(
      before.map((row) => {
        const { dir, codexName } = storageNames(row.runner_key as string)!;
        return { ...row, session_id: row.session_id ?? id(row.runner_key as string), storage_dir: dir, codex_name: codexName, owner_dir: row.owner_dir ?? "slack-" };
      }),
    );
    // The session's next start finds the row by its key and names it.
    const start = slackSpec("tt-ids", await sessionIdFor(nulled)) as any;
    start.session.origin.slack = { ...start.session.origin.slack, teamId: "T1", threadTs: "1.2" };
    await stub.start(start);
    expect(await inside(stub, (_i, state) => rows(state).find((row) => row.runner_key === nulled)!.session_id)).toBe(await sessionIdFor(nulled));
    await expect(inside(stub, (_i, state) => void state.storage.sql.exec("UPDATE sessions SET session_id = NULL"))).rejects.toThrow(/NOT NULL/);
    expect(await inside(stub, (_i, state) => [...state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' AND sql IS NOT NULL ORDER BY name")].map((r) => r.name))).toEqual(["sessions_session_id", "sessions_updated"]);
  });

  it("leaves the table as it was and says so when making session_id NOT NULL fails", async () => {
    const { stub } = await computer("tt-ids-fail");
    await stub.start(spec("tt-ids-fail", SESSION(1)));
    const said: string[] = [];
    const error = console.error;
    console.error = (line: unknown) => void said.push(String(line));
    try {
      await inside(stub, (instance, state) => {
        const { sql } = state.storage;
        const tables = () => [...sql.exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE name IN ('sessions', 'sessions_new') ORDER BY name")];
        const rows = () => [...sql.exec("SELECT * FROM sessions ORDER BY runner_key")];
        const ddl = tables()[0]!.sql;
        const old = ddl.replace(/session_id TEXT NOT NULL/, "session_id TEXT").replace(/^CREATE TABLE "?sessions"?/, "CREATE TABLE sessions_old");
        sql.exec(`${old}; INSERT INTO sessions_old SELECT * FROM sessions; DROP TABLE sessions; ALTER TABLE sessions_old RENAME TO sessions;`);
        sql.exec("INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, created_at, updated_at) VALUES ('T1:C1:1.2', NULL, 'T1', 'C1', '1', 'Old', 1, 2)");
        // What the rebuild cannot get past, after it has filled the null.
        sql.exec("CREATE TABLE sessions_new (x)");
        const before = { tables: tables(), rows: rows() };
        expect(() => new instance.constructor(state, instance.env)).toThrow(/sessions_new/);
        expect({ tables: tables(), rows: rows() }).toEqual(before);
        // And again, the same: nothing is half done.
        expect(() => new instance.constructor(state, instance.env)).toThrow(/sessions_new/);
        expect({ tables: tables(), rows: rows() }).toEqual(before);
        sql.exec("DROP TABLE sessions_new");
        new instance.constructor(state, instance.env);
        expect(rows().every((row) => typeof row.session_id === "string")).toBe(true);
      });
    } finally {
      console.error = error;
    }
    const reports = said.filter((line) => line.includes("computer.session_ids_required")).map((line) => JSON.parse(line));
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({ level: "error", rows: 2, nulls: 1, conflicts: 0 });
    expect(reports[0].error).toMatch(/sessions_new/);
  });

  const NAMED = "computer.session_storage_named";
  const names = (state: DurableObjectState) =>
    Object.fromEntries([...state.storage.sql.exec<{ key: string; dir: string | null; codex: string | null }>("SELECT runner_key AS key, storage_dir AS dir, codex_name AS codex FROM sessions")].map((r) => [r.key, [r.dir, r.codex]]));
  const made = (key: string) => [storageNames(key)!.dir, storageNames(key)!.codexName];
  /** A row as a build from before the names inserts it. */
  const insertOld = (state: DurableObjectState, key: string, id: string) =>
    void state.storage.sql.exec("INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, origin_type, created_at, updated_at) VALUES (?, ?, 'T1', 'C1', '1', 'Old', 'slack', 1, 2)", key, id);
  /** What `fn` logs of the names, on either stream. */
  async function saidOfNames(fn: () => Promise<unknown>): Promise<any[]> {
    const said: string[] = [];
    const { log, error } = console;
    console.log = console.error = (line: unknown) => void said.push(String(line));
    try {
      await fn();
    } finally {
      Object.assign(console, { log, error });
    }
    return said.filter((line) => line.includes(NAMED)).map((line) => JSON.parse(line));
  }

  it("names a session's files with its row, and keeps the names when it is started again or its thread is adopted", async () => {
    const org = "tt-names";
    const key = `T${org}:C1:1.2`;
    const { stub } = await computer(org);
    await stub.start(spec(org, SESSION(1)));
    await stub.start(slackSpec(org, SESSION(2)));
    const first = { [SESSION(1)]: made(SESSION(1)), [key]: made(key) };
    expect(await inside(stub, (_i, state) => names(state))).toEqual(first);
    // Not made again from anything: a name that differs from today's stays.
    await inside(stub, (_i, state) => void state.storage.sql.exec("UPDATE sessions SET storage_dir = 'kept', codex_name = 'kept-codex' WHERE runner_key = ?", key));
    await stub.start(slackSpec(org, SESSION(2)));
    // Late adoption: the thread's row, found by its old key, takes the session's id.
    await stub.start(slackSpec(org, SESSION(3)));
    expect(await inside(stub, (_i, state) => names(state))).toEqual({ ...first, [key]: ["kept", "kept-codex"] });
    // The old key still finds it, for the Slack thread and for what was posted with that key; the id it had finds nothing.
    expect(await stub.slackThreadRan(key)).toBe(true);
    expect(await inside(stub, (instance) => [instance.api.rowByKey(key)?.sessionId, instance.api.row(SESSION(3))?.key, instance.api.row(SESSION(2))])).toEqual([SESSION(3), key, undefined]);
  });

  it("names the files of rows without names as it wakes, once, and touches no name there is", async () => {
    const org = "tt-names-wake";
    const { stub } = await computer(org);
    await stub.start(spec(org, SESSION(1)));
    await inside(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE sessions SET storage_dir = 'kept', codex_name = 'kept-codex'");
      insertOld(state, "T1:C1:1.1", SESSION(2));
      insertOld(state, "T1:C1-1.1", SESSION(3));
      insertOld(state, "::", SESSION(4));
    });
    await evictDurableObject(stub);
    const filled = { [SESSION(1)]: ["kept", "kept-codex"], "T1:C1:1.1": made("T1:C1:1.1"), "T1:C1-1.1": made("T1:C1-1.1"), "::": [null, null] };
    expect(await inside(stub, (_i, state) => names(state))).toEqual(filled);
    // A build from before the names runs again and adds a row: the next wake names that one.
    const said = await saidOfNames(() => inside(stub, (instance, state) => {
      insertOld(state, "T1:C1:2.2", SESSION(5));
      new instance.constructor(state, instance.env);
    }));
    expect(said).toEqual([{ level: "info", event: NAMED, organizationId: org, unnamed: 2, filled: 1, invalid: 1, named: 4, shared: 1 }]);
    expect(await inside(stub, (_i, state) => names(state))).toEqual({ ...filled, "T1:C1:2.2": made("T1:C1:2.2") });
  });

  it("names none, says so and still starts when a name cannot be written, and names them at the next wake", async () => {
    const org = "tt-names-fail";
    const { stub } = await computer(org);
    const said = await saidOfNames(() => inside(stub, (instance, state) => {
      insertOld(state, "T1:C1:1.1", SESSION(1));
      insertOld(state, "T1:C1:1.2", SESSION(2));
      state.storage.sql.exec("CREATE TRIGGER no_names BEFORE UPDATE OF storage_dir ON sessions WHEN OLD.runner_key = 'T1:C1:1.2' BEGIN SELECT RAISE(ABORT, 'no names'); END");
      new instance.constructor(state, instance.env);
      expect(names(state)).toEqual({ "T1:C1:1.1": [null, null], "T1:C1:1.2": [null, null] });
      state.storage.sql.exec("DROP TRIGGER no_names");
      new instance.constructor(state, instance.env);
      expect(names(state)).toEqual({ "T1:C1:1.1": made("T1:C1:1.1"), "T1:C1:1.2": made("T1:C1:1.2") });
    }));
    expect(said).toEqual([
      { level: "error", event: NAMED, organizationId: org, unnamed: 2, filled: 0, invalid: 0, error: expect.stringContaining("no names") },
      { level: "info", event: NAMED, organizationId: org, unnamed: 2, filled: 2, invalid: 0, named: 2, shared: 0 },
    ]);
  });

  it("pins a row's folder as it wakes: where the host has it, else its owner's of today, and never again", async () => {
    const org = "tt-owner-dir";
    const { stub } = await computer(org);
    const PINNED = "computer.session_owner_dir_pinned";
    const dirs = (state: DurableObjectState) =>
      Object.fromEntries([...state.storage.sql.exec<{ key: string; dir: string | null }>("SELECT runner_key AS key, owner_dir AS dir FROM sessions")].map((r) => [r.key, r.dir]));
    const said: any[] = [];
    const { log } = console;
    console.log = (line: unknown) => void (String(line).includes(PINNED) && said.push(JSON.parse(String(line))));
    try {
      await inside(stub, (instance, state) => {
        const { sql } = state.storage;
        const row = (key: string, id: string, owner: string | null, member: string | null, fork: string | null) => {
          insertOld(state, key, id);
          sql.exec("UPDATE sessions SET owner_id = ?, owner_user_id = ?, fork_path = ? WHERE runner_key = ?", owner, member, fork, key);
        };
        // Its member came after its workspace.
        row("T1:C1:1.1", SESSION(1), null, "usr_a", "/data/people/slack-/sessions/T1-C1-1-1");
        row("T1:C1:1.2", SESSION(2), "U1", "usr_a", "/data/people/slack-u1/sessions/T1-C1-1-2");
        // Never ran; and a path that is not this session's says nothing.
        row("T1:C1:1.3", SESSION(3), null, "usr_a", null);
        row("T1:C1:1.4", SESSION(4), "U1", null, "/data/people/slack-/sessions/T1-C1-9-9");
        row("T1:C1:1.5", SESSION(5), "U1", null, "/workspace");
        new instance.constructor(state, instance.env);
        const pinned = { "T1:C1:1.1": "slack-", "T1:C1:1.2": "slack-u1", "T1:C1:1.3": "user-usr_a", "T1:C1:1.4": "slack-u1", "T1:C1:1.5": "slack-u1" };
        expect(dirs(state)).toEqual(pinned);
        sql.exec("UPDATE sessions SET owner_id = NULL, owner_user_id = 'usr_b', fork_path = NULL");
        new instance.constructor(state, instance.env);
        expect(dirs(state)).toEqual(pinned);
      });
    } finally {
      console.log = log;
    }
    expect(said).toEqual([{ level: "info", event: PINNED, organizationId: org, unpinned: 5, filled: 5, reported: 2, moved: 1 }]);
  });

  it("owns a linked member's Slack thread by the Slack user the Slack actor links them to", async () => {
    const { stub } = await computer("tt-owner");
    const member = "usr_01hzy3v8k2m4n6p8q0r2s4t6v8";
    await inside(stub, (instance) => {
      const slack = instance.actors.slack();
      instance.actors.slack = () => ({ ...slack, slackUserOf: async (m: string) => (m === member ? "U7" : undefined) });
    });
    const start = slackSpec("tt-owner", SESSION(1)) as any;
    start.session.owner = { id: member, name: "Ada", email: null };
    await stub.start(start);
    const owner = await inside(stub, (_i, state) => [...state.storage.sql.exec<{ owner_id: string | null }>("SELECT owner_id FROM sessions WHERE session_id = ?", SESSION(1))][0]?.owner_id);
    expect(owner).toBe("U7");
  });

  it("starts a session with nothing waiting by a start frame carrying its role", async () => {
    const { stub } = await computer("tt-start");
    const { frames } = await host("tt-start");
    await stub.start(spec("tt-start", SESSION(1), { name: "track", trackId: "trk_1" }));
    const start = await until(() => frames.find((frame) => frame.t === "start"), (frame) => !!frame, "start frame");
    expect(start).toMatchObject({ epoch: 3, lastSeq: 7, role: { name: "track", trackId: "trk_1" }, session: { sessionId: SESSION(1), kind: "api", role: { name: "track", trackId: "trk_1" } } });
  });

  it("a child of a Slack thread, in no Slack thread of its own, goes to the host as an API session of the same owner", async () => {
    const org = "tt-slack-child";
    const { stub } = await computer(org);
    const { frames } = await host(org);
    const child = slackSpec(org, SESSION(2)) as any;
    child.session.origin.slack = null;
    // Its brief was announced in the channel: Slack is among its surfaces, and still no thread the runner writes to.
    const announced = slackSpec(org, SESSION(3)) as any;
    announced.session.origin.slack = null;
    announced.session.surfaces = [{ id: "sf_1", kind: "slack", link: { slack: { teamId: `T${org}`, channelId: "C1", channelName: null, threadTs: "9.9", url: null }, client: null }, since: new Date().toISOString() }];
    await stub.start(slackSpec(org, SESSION(1)));
    await stub.start(child);
    await stub.start(announced);
    const [parent, ...children] = await until(() => frames.filter((frame) => frame.t === "start").map((frame) => frame.session), (all) => all.length === 3, "start frames");
    expect(parent).toMatchObject({ kind: "thread", channel: "C1", threadTs: "1.2", teamId: `T${org}` });
    expect(children.map((session) => session.sessionId)).toEqual([SESSION(2), SESSION(3)]);
    for (const session of children) {
      expect(session).toMatchObject({ key: session.sessionId, kind: "api", origin: { type: "slack" } });
      for (const field of ["channel", "threadTs", "teamId"]) expect(session).not.toHaveProperty(field);
      // The host finds a thread's workspace by its owner's folder: the child keeps the one it has.
      expect(session.owner).toEqual(parent.owner);
    }
  });

  it("drains an inbox entry as an api frame keyed by the entry's id and reports it delivered", async () => {
    const { stub, fakes } = await computer("tt-drain");
    const { frames } = await host("tt-drain");
    fakes.entries = [entry("in_1"), entry("in_2", "interrupt", {})];
    await stub.start(spec("tt-drain", SESSION(1)));
    await stub.drain(SESSION(1));
    await until(() => fakes.delivered, (all) => all.length === 2, "delivered");
    const api = frames.filter((frame) => frame.t === "api");
    expect(api.map((frame) => [frame.method, frame.idempotencyKey])).toEqual([["turns.send", "in_1"], ["sessions.interrupt", "in_2"]]);
    expect(api[0]).toMatchObject({
      sessionId: SESSION(1),
      params: { sessionId: SESSION(1), input: "go", turnId: "turn_in_1" },
      member: "usr_01hzy3v8k2m4n6p8q0r2s4t6v8",
      epoch: 3,
      lastSeq: 7,
      model: { mode: "managed" },
      session: { sessionId: SESSION(1) },
    });
    expect(fakes.delivered).toEqual([
      { id: "in_1", outcome: { ok: true, result: { accepted: "in_1" } } },
      { id: "in_2", outcome: { ok: true, result: { accepted: "in_2" } } },
    ]);
    // No runner row, no drain.
    fakes.entries = [entry("in_3")];
    await stub.drain(SESSION(9));
    expect(fakes.delivered).toHaveLength(2);
  });

  it("an idle start sends no start frame, and delivers what was accepted before its row was there (design 028 6.4)", async () => {
    const { stub, fakes } = await computer("tt-idle");
    const { frames } = await host("tt-idle");
    // Nothing waiting: nothing is sent, and no runner is started.
    await stub.start({ ...(spec("tt-idle", SESSION(1)) as object), idle: true } as never);
    await sleep(50);
    expect(frames.filter((frame) => frame.t === "start" || frame.t === "api")).toEqual([]);
    // The first message's drain came before the row and was dropped; the idle start reads the inbox once.
    fakes.entries = [entry("in_1")];
    await stub.drain(SESSION(2));
    expect(fakes.delivered).toEqual([]);
    await stub.start({ ...(spec("tt-idle", SESSION(2)) as object), idle: true } as never);
    await until(() => fakes.delivered, (all) => all.length === 1, "delivered");
    expect(frames.filter((frame) => frame.t === "api").map((frame) => frame.idempotencyKey)).toEqual(["in_1"]);
  });

  it("a turn entry's id is the turnId the host is sent (spec 40.2): one id from the inbox to the log", async () => {
    const { stub, fakes } = await computer("tt-turn-id");
    const { frames } = await host("tt-turn-id");
    const turn = "tn_0123456789ab";
    fakes.entries = [entry(turn, "turn", { input: "go", ifBusy: "queue" }), entry("ie_0123456789abcdef", "interrupt", {})];
    await stub.start(spec("tt-turn-id", SESSION(1)));
    await stub.drain(SESSION(1));
    await until(() => fakes.delivered, (all) => all.length === 2, "delivered");
    const api = frames.filter((frame) => frame.t === "api");
    expect(api[0]).toMatchObject({ method: "turns.send", idempotencyKey: turn, params: { input: "go", ifBusy: "queue", turnId: turn } });
    expect(api[1]!.params).toEqual({ sessionId: SESSION(1) });
  });

  it("takes the drain with no host, owes it, and drains at hello", async () => {
    const { stub, fakes } = await computer("tt-waking");
    fakes.entries = [entry("in_1")];
    await stub.start(spec("tt-waking", SESSION(1)));
    await stub.drain(SESSION(1));
    expect(fakes.delivered).toEqual([]);
    const { frames } = await host("tt-waking");
    await until(() => fakes.delivered, (all) => all.length === 1, "delivered at hello");
    expect(frames.filter((frame) => frame.t === "api").map((frame) => frame.idempotencyKey)).toEqual(["in_1"]);
    expect(fakes.delivered[0]).toEqual({ id: "in_1", outcome: { ok: true, result: { accepted: "in_1" } } });
  });

  it("reports no credits and a refused model route by their codes, sending nothing", async () => {
    const { stub, fakes } = await computer("tt-refused");
    const { frames } = await host("tt-refused");
    await stub.start(spec("tt-refused", SESSION(1)));
    await until(() => frames, (all) => all.some((frame) => frame.t === "start"), "start frame");
    fakes.admitted = false;
    fakes.entries = [entry("in_1")];
    await stub.drain(SESSION(1));
    fakes.admitted = true;
    fakes.refused = true;
    fakes.entries = [entry("in_2")];
    await stub.drain(SESSION(1));
    expect(fakes.delivered.map((d) => [d.id, d.outcome.ok === false && d.outcome.code])).toEqual([["in_1", "insufficient_credits"], ["in_2", "model_refused"]]);
    expect(frames.filter((frame) => frame.t === "api")).toEqual([]);
  });

  it("an organization out of credits: the turn is refused before the computer wakes, and its Slack thread owed the paywall with plan and halt reason", async () => {
    const { stub, fakes } = await computer("tt-paywall");
    await stub.start(slackSpec("tt-paywall", SESSION(1)));
    fakes.admitted = false;
    fakes.onPro = true;
    fakes.haltReason = "payment";
    fakes.entries = [entry("in_1")];
    await stub.drain(SESSION(1));
    await until(() => fakes.events, (all) => all.length > 0, "paywall measured");
    expect(fakes.delivered.map((d) => [d.id, d.outcome.ok === false && d.outcome.code])).toEqual([["in_1", "insufficient_credits"]]);
    expect(fakes.wakes).toBe(0);
    expect(fakes.billing).toEqual([{ kind: "paywall", sessionId: SESSION(1), onPro: true, haltReason: "payment" }]);
    expect(fakes.events).toEqual([["billing.paywall_shown", { data: { reason: "payment", surface: "slack" } }]]);
  });

  it("admitted again: Slack is owed `admitted` once, and a standing warning once per reason and run", async () => {
    const { stub, fakes } = await computer("tt-admitted");
    await stub.start(slackSpec("tt-admitted", SESSION(1)));
    fakes.admitted = false;
    fakes.entries = [entry("in_1")];
    await stub.drain(SESSION(1));
    await until(() => fakes.billing, (all) => all.length === 1, "paywall owed");
    fakes.admitted = true;
    fakes.warning = { reason: "credits_low", since: 5 };
    fakes.entries = [entry("in_2")];
    await stub.drain(SESSION(1));
    await until(() => fakes.billing, (all) => all.length === 3, "admitted and warning owed");
    fakes.entries = [entry("in_3")];
    await stub.drain(SESSION(1));
    fakes.warning = { reason: "credits_low", since: 9 };
    fakes.entries = [entry("in_4")];
    await stub.drain(SESSION(1));
    await until(() => fakes.billing, (all) => all.length === 4, "the new run's warning owed");
    await sleep(50);
    expect(fakes.billing).toEqual([
      { kind: "paywall", sessionId: SESSION(1), onPro: false, haltReason: null },
      { kind: "admitted" },
      { kind: "warning", reason: "credits_low", since: 5, sessionId: SESSION(1) },
      { kind: "warning", reason: "credits_low", since: 9, sessionId: SESSION(1) },
    ]);
    expect(fakes.events.filter(([name]) => name === "billing.warning_shown")).toEqual([
      ["billing.warning_shown", { data: { reason: "credits_low", surface: "slack" } }],
      ["billing.warning_shown", { data: { reason: "credits_low", surface: "slack" } }],
    ]);
    expect(fakes.wakes).toBeGreaterThan(0);
  });

  it("a warning Slack could not tell anyone is owed again on the next turn; an API session hears no paywall", async () => {
    const { stub, fakes } = await computer("tt-missed");
    await stub.start(spec("tt-missed", SESSION(1)));
    fakes.warning = { reason: "trial_days", since: null };
    fakes.told = "missed";
    fakes.entries = [entry("in_1")];
    await stub.drain(SESSION(1));
    await until(() => fakes.billing, (all) => all.length === 1, "warning owed");
    await sleep(20);
    fakes.told = "shown";
    fakes.entries = [entry("in_2")];
    await stub.drain(SESSION(1));
    await until(() => fakes.billing, (all) => all.length === 2, "warning owed again");
    fakes.admitted = false;
    fakes.entries = [entry("in_3")];
    await stub.drain(SESSION(1));
    await sleep(50);
    expect(fakes.billing.map((n) => n.kind)).toEqual(["warning", "warning"]);
    expect(fakes.events.map(([name]) => name)).toEqual(["billing.warning_shown"]);
  });

  it("a turn the model provider refused for credits owes its thread the paywall", async () => {
    const { stub, fakes } = await computer("tt-midturn");
    await stub.start(slackSpec("tt-midturn", SESSION(1)));
    await inside(stub, (instance) => instance.outOfCredits("Ttt-midturn:C1:1.2"));
    await until(() => fakes.billing, (all) => all.length === 1, "paywall owed");
    expect(fakes.billing).toEqual([{ kind: "paywall", sessionId: SESSION(1), onPro: false, haltReason: null }]);
  });

  it("forwards deltas to Live only for a session with a runner row, and relays watch and block", async () => {
    const { stub, fakes } = await computer("tt-delta");
    const { frames, socket } = await host("tt-delta");
    await stub.start(spec("tt-delta", SESSION(1)));
    const deltas = [{ type: "text", turnId: "turn_1", data: "he", offset: 0 }];
    socket.send(JSON.stringify({ t: "delta", sessionId: SESSION(2), epoch: 3, deltas }));
    socket.send(JSON.stringify({ t: "delta", sessionId: SESSION(1), epoch: 3, deltas }));
    await until(() => fakes.published, (all) => all.length > 0, "delta published");
    await sleep(50);
    expect(fakes.published).toEqual([{ stream: `deltas:${SESSION(1)}`, frame: { epoch: 3, deltas } }]);
    // A stamped delta notes when it got here; an unstamped one and a malformed one pass as they came (design 022, 8.2).
    const got = Date.now();
    const stamped = [{ type: "text", turnId: "turn_1", data: "he", offset: 0, at: 1000, hops: { h: 1010 } }, null];
    socket.send(JSON.stringify({ t: "delta", sessionId: SESSION(1), epoch: 3, deltas: stamped }));
    await until(() => fakes.published, (all) => all.length > 1, "stamped delta published");
    const [hopped, bad] = (fakes.published[1]!.frame as { deltas: [{ at: number; hops: { h: number; c: number } }, null] }).deltas;
    expect(hopped).toMatchObject({ at: 1000, hops: { h: 1010 } });
    expect(hopped.hops.c).toBeGreaterThanOrEqual(got);
    expect(bad).toBeNull();
    const lease = Date.now() + 60_000;
    await stub.watch(SESSION(1), lease);
    // Older renewals arriving late cannot shorten the newer lease or erase it on redial.
    await stub.watch(SESSION(1), lease - 1_000);
    await stub.watch(SESSION(1), Date.now() - 1);
    await stub.watch(SESSION(2), lease);
    await stub.block(SESSION(1), "blk_1");
    await until(() => frames, (all) => all.some((frame) => frame.t === "block"), "block frame");
    expect(frames.filter((frame) => frame.t === "watch")).toEqual([{ t: "watch", sessionId: SESSION(1), until: lease }]);
    expect(frames.filter((frame) => frame.t === "block")).toEqual([{ t: "block", sessionId: SESSION(1), blockId: "blk_1" }]);
  });

  // The thread feed's watch has the host send a Slack turn's live text with no browser open: Live says nobody reads it,
  // and the Computer publishes no more of that session until a browser's watch. No timer and nothing kept: an object
  // that woke publishes once and is told again.
  it("stops publishing live text Live says nobody reads, until a browser watches", async () => {
    const { stub, fakes } = await computer("tt-unread");
    const { socket } = await host("tt-unread");
    await stub.start(spec("tt-unread", SESSION(1)));
    await stub.start(spec("tt-unread", SESSION(2)));
    let watched = false;
    const answers: (() => void)[] = [];
    let hold = false;
    await inside(stub, (instance) => {
      instance.actors.live = () => ({
        publish: async (stream: string, frame: unknown) => {
          fakes.published.push({ stream, frame });
          // The second session only marks where the frames have got to: it is always read.
          const said = { head: "", watched: watched || stream === `deltas:${SESSION(2)}` };
          if (hold) await new Promise<void>((resolve) => answers.push(resolve));
          return said;
        },
      });
    });
    const delta = (sessionId: string, text: string) => socket.send(JSON.stringify({ t: "delta", sessionId, epoch: 3, deltas: [{ type: "text", turnId: "turn_1", data: text, offset: 0 }] }));
    const texts = () => fakes.published.map(({ stream, frame }) => `${stream.slice(-1)}:${frame.deltas[0].data}`);
    const settled = async () => {
      delta(SESSION(2), "mark");
      await until(texts, (all) => all.at(-1) === "2:mark", "frames before the mark handled");
      await sleep(20);
      fakes.published.pop();
    };
    watched = true;
    delta(SESSION(1), "a");
    delta(SESSION(1), "b");
    await settled();
    expect(texts()).toEqual(["1:a", "1:b"]);
    // Nobody reads: the one that learns it is the last.
    watched = false;
    delta(SESSION(1), "c");
    await settled();
    delta(SESSION(1), "d");
    delta(SESSION(1), "e");
    await settled();
    expect(texts()).toEqual(["1:a", "1:b", "1:c"]);
    // A browser subscribes: Live sends its watch, and the next text is published.
    watched = true;
    await stub.watch(SESSION(1), Date.now() + 60_000);
    delta(SESSION(1), "f");
    await settled();
    expect(texts()).toEqual(["1:a", "1:b", "1:c", "1:f"]);
    // The browser briefly leaves and returns while its previous host lease still runs.
    // Its new watch has not arrived yet. Main would have published that first text.
    watched = false;
    delta(SESSION(1), "left");
    await settled();
    watched = true;
    delta(SESSION(1), "back");
    await settled();
    expect(texts().slice(-2)).toEqual(["1:left", "1:back"]);
    // A "nobody reads" that left Live before the browser's watch and arrives after it is not believed.
    watched = false;
    hold = true;
    delta(SESSION(1), "g");
    await until(() => answers, (all) => all.length === 1, "publish held");
    hold = false;
    watched = true;
    await stub.watch(SESSION(1), Date.now() + 60_000);
    // Answered from inside the object that waits on it.
    // A stale reply must still be harmless after the lease expires.
    await inside(stub, (instance) => {
      instance.api.now = () => Date.now() + 120_000;
      answers[0]!();
    });
    await sleep(20);
    delta(SESSION(1), "h");
    await settled();
    expect(texts()).toEqual(["1:a", "1:b", "1:c", "1:f", "1:left", "1:back", "1:g", "1:h"]);
  });

  // The thread's writer reads live text as a browser does, and the host sends it only under a watch: the Computer
  // holds one for a session whose thread is fed, and tells the host the later of it and a browser's.
  it("watches a session for its thread's writer, and a browser's shorter lease does not cut that short", async () => {
    const org = "tt-thread-watch";
    const { stub } = await computer(org);
    const { frames, socket } = await host(org);
    const start = slackSpec(org, SESSION(1)) as any;
    start.session.surfaces = [{ id: "sf_1", kind: "slack", link: { slack: { team: `T${org}`, channel: "C1", ts: "1.2" }, client: null }, since: new Date().toISOString() }];
    await stub.start(start);
    await inside(stub, (instance, state) => {
      state.storage.sql.exec("UPDATE sessions SET thread_writer = ? WHERE session_id = ?", "ab".repeat(32), SESSION(1));
      const say = () => Promise.resolve();
      instance.actors.threadWriter = () => ({ open: say, events: say, deltas: say, committed: say });
    });
    const watches = () => frames.filter((frame) => frame.t === "watch") as { sessionId: string; until: number }[];
    const from = Date.now();
    socket.send(JSON.stringify({ t: "delta", sessionId: SESSION(1), epoch: 3, deltas: [{ type: "message.delta", turnId: "turn_1", data: { blockId: "b1", text: "he" }, offset: 0 }] }));
    await until(watches, (all) => all.length > 0, "the feed's watch");
    const fed = watches().at(-1)!;
    expect(fed.sessionId).toBe(SESSION(1));
    expect(fed.until).toBeGreaterThanOrEqual(from + 3_600_000);
    const told = watches().length;
    // A browser that watches for less, then one that watches for longer.
    await stub.watch(SESSION(1), Date.now() + 30_000);
    await until(watches, (all) => all.length > told, "the browser's watch relayed");
    expect(watches().at(-1)!.until).toBe(fed.until);
    const longer = fed.until + 600_000;
    await stub.watch(SESSION(1), longer);
    await until(watches, (all) => all.length > told + 1, "the longer watch relayed");
    expect(watches().at(-1)!.until).toBe(longer);
  });

  // Design 029, S4, decision 4 at the Computer's seam: the thread's writer hears events beside the append and
  // `committed` only with the log's own answer, and nothing on the journal's path waits for the writer.
  it("says a batch to the thread's writer beside the append, and `committed` only when the log answered that it holds it", async () => {
    const org = "tt-thread-feed";
    const { stub } = await computer(org);
    const { frames, socket } = await host(org);
    const thread = { team: `T${org}`, channel: "C1", ts: "1.2" };
    const start = slackSpec(org, SESSION(1)) as any;
    start.session.surfaces = [{ id: "sf_1", kind: "slack", link: { slack: thread, client: null }, since: new Date().toISOString() }];
    await stub.start(start);
    // The writer's id is in the session's row from its claim (design 029, S6): it is all the feed reaches the writer by.
    await inside(stub, (_instance, state) => void state.storage.sql.exec("UPDATE sessions SET thread_writer = ? WHERE session_id = ?", "ab".repeat(32), SESSION(1)));
    const said: [string, any][] = [];
    const answers: ((result: unknown) => void)[] = [];
    let hang = false;
    await inside(stub, (instance) => {
      const log = instance.actors.log();
      instance.actors.log = () => ({ ...log, append: () => new Promise((resolve) => answers.push(resolve)) });
      const say = (what: string) => (input: unknown) => (said.push([what, input]), hang ? new Promise<void>(() => undefined) : Promise.resolve());
      instance.actors.threadWriter = (to: unknown) => (expect(to).toBe("ab".repeat(32)), { open: say("open"), events: say("events"), deltas: say("deltas"), committed: say("committed") });
    });
    const event = (seq: number) => ({ id: `ev_${seq}`, seq, createdAt: new Date().toISOString(), sessionId: SESSION(1), turnId: "turn_1", type: "message.completed", actor: null, data: { blockId: `b${seq}`, text: "hello" } });
    const batch = (epoch: number, ...seqs: number[]) => socket.send(JSON.stringify({ t: "journal", sessionId: SESSION(1), epoch, events: seqs.map(event) }));
    const summary = { lastSeq: 8, logEpoch: 3, epochStartSeq: 1, status: "idle", title: null, settings: null, activeTurnId: null, queued: [], asks: [], subagents: [], lastTurn: null, lastText: null, context: { usedTokens: null, windowTokens: null }, lastActiveAt: null, syncedAt: null };
    const acks = () => frames.filter((frame) => frame.t === "journal-ack");
    // Answered inside the object: a promise made there is settled there.
    const answer = (result: unknown) => inside(stub, () => answers.shift()!(result));

    // An append that is late: the writer has the events while the log has not answered, and is not told they are held.
    batch(3, 8);
    await until(() => said, (all) => all.length === 1, "events said");
    expect(said[0]).toEqual(["events", { session: SESSION(1), epoch: 3, events: [{ id: "ev_8", seq: 8, type: "message.completed", turnId: "turn_1", actor: null, data: { blockId: "b8", text: "hello" } }] }]);
    await sleep(40);
    expect(said).toHaveLength(1);
    expect(acks()).toEqual([]);
    await answer({ ok: true, ack: 8, summary });
    await until(acks, (all) => all.length === 1, "journal-ack");
    expect(said[1]).toEqual(["committed", { session: SESSION(1), epoch: 3, seq: 8 }]);

    // The batch said again (a host that reconnected, a Computer that restarted): said again, and `committed` is the
    // log's answer, not the batch's last seq.
    batch(3, 8, 9);
    await until(() => said, (all) => all.length === 3, "events said again");
    await answer({ ok: true, ack: 8, summary });
    await until(acks, (all) => all.length === 2, "second journal-ack");
    expect(said[3]).toEqual(["committed", { session: SESSION(1), epoch: 3, seq: 8 }]);

    // An append the log refuses (a writer of an older generation): the events were said, and are never said to be held.
    batch(2, 9);
    await until(() => said, (all) => all.length === 5, "refused events said");
    await answer({ ok: false, reason: "stale_epoch", logEpoch: 3, ack: 8 });
    await sleep(60);
    expect(said.map(([what]) => what)).toEqual(["events", "committed", "events", "committed", "events"]);
    expect(acks()).toHaveLength(2);

    // A writer that never answers holds nothing up: the host has its ack.
    hang = true;
    batch(3, 9);
    await until(() => answers, (all) => all.length === 1, "append asked");
    await answer({ ok: true, ack: 9, summary: { ...summary, lastSeq: 9 } });
    await until(acks, (all) => all.length === 3, "ack past a writer that hangs");
    expect(acks()[2]).toEqual({ t: "journal-ack", sessionId: SESSION(1), epoch: 3, seq: 9 });
    expect(said.slice(5).map(([what]) => what)).toEqual(["events", "committed"]);
  });

  // Work 218, E2·W: the runner of a published bot's conversation knows nothing of Slack, and its writer is told by the platform.
  it("a published bot's conversation is fed to its place's writer, and its host is told nothing of the place or of what a turn answers", async () => {
    const org = "tt-thread-feed-bot";
    const { stub, fakes } = await computer(org);
    const { frames, socket } = await host(org, 9, undefined, ["published-bots"]);
    const place = { id: "sf_dm", thread: { team: `T${org}`, channel: "D777", ts: null, bot: "cs_botofslack0001" } };
    const start = { ...(spec(org, SESSION(1)) as any), bot: { id: "cs_botofslack0001", name: "Docs" }, place };
    await stub.start(start as never);
    const writer = "cd".repeat(32);
    const asked: unknown[][] = [];
    const said: [string, any][] = [];
    await inside(stub, (instance) => {
      const slack = instance.actors.slack();
      instance.actors.slack = () => ({ ...slack, threadWriter: async (...args: unknown[]) => (asked.push(args), writer) });
      const say = (what: string) => async (input: unknown) => void said.push([what, input]);
      instance.actors.threadWriter = () => ({ open: say("open"), events: say("events"), deltas: say("deltas"), committed: say("committed") });
    });
    const body = { input: "go", ifBusy: "queue", asked: { root: "1700000777.000100", person: "UASKER" } };
    fakes.entries.push(entry("tn_0123456789ab", "turn", body));
    await stub.drain(SESSION(1));
    await until(() => said, (all) => all.length === 1, "the open");
    expect(asked).toEqual([[`slack:T${org}:D777`, SESSION(1), expect.stringMatching(/^[0-9a-f]{64}$/), "cs_botofslack0001"]]);
    const dispatched = await inside(stub, (instance) => Number(instance.setting("threadDispatched")));
    expect(said[0]).toEqual(["open", expect.objectContaining({ surface: place, turnId: "tn_0123456789ab", asked: [{ turn: "tn_0123456789ab", dispatched, root: "1700000777.000100", person: "UASKER" }], about: expect.objectContaining({ starter: "UASKER" }) })]);
    const turn = await until(() => frames.find((frame) => frame.t === "api"), (frame) => !!frame, "the turn at the host");
    expect(turn.params).toEqual({ sessionId: SESSION(1), turnId: "tn_0123456789ab", input: "go", ifBusy: "queue" });
    for (const secret of ["D777", "1700000777", "UASKER", "sf_dm"]) expect(JSON.stringify(frames)).not.toContain(secret);

    // An object that has it in no memory reads the place from the row.
    await inside(stub, (instance) => instance.api.threads.shown.clear());
    socket.send(JSON.stringify({ t: "delta", sessionId: SESSION(1), epoch: 3, deltas: [{ type: "message.delta", turnId: "tn_0123456789ab", data: { blockId: "b1", text: "he" }, offset: 0 }] }));
    await until(() => said, (all) => all.some(([what]) => what === "deltas"), "the live text at the writer");
  });

  it("a child announced in its parent's channel has no thread of its own: no writer hears of it", async () => {
    const org = "tt-thread-feed-child";
    const { stub, fakes } = await computer(org);
    const { frames, socket } = await host(org);
    const child = slackSpec(org, SESSION(2)) as any;
    child.session.origin.slack = null;
    child.session.surfaces = [{ id: "sf_1", kind: "slack", link: { slack: { team: `T${org}`, channel: "C1", ts: "9.9" }, client: null }, since: new Date().toISOString() }];
    await stub.start(child);
    let asked = 0;
    await inside(stub, (instance) => {
      const log = instance.actors.log();
      instance.actors.log = () => ({ ...log, append: async () => ({ ok: false, reason: "stale_epoch", logEpoch: 3, ack: 0 }) });
      instance.actors.threadWriter = () => (asked++, {});
    });
    fakes.entries.push(entry("in_1"));
    await stub.drain(SESSION(2));
    await until(() => frames, (all) => all.some((frame) => frame.t === "api"), "the turn at the host");
    socket.send(JSON.stringify({ t: "journal", sessionId: SESSION(2), epoch: 3, events: [{ id: "ev_1", seq: 1, createdAt: new Date().toISOString(), sessionId: SESSION(2), turnId: "turn_1", type: "message.completed", actor: null, data: { blockId: "b1", text: "hello" } }] }));
    socket.send(JSON.stringify({ t: "delta", sessionId: SESSION(2), epoch: 3, deltas: [{ type: "message.delta", turnId: "turn_1", data: { blockId: "b2", text: "he" }, offset: 0 }] }));
    await until(() => fakes.published, (all) => all.length > 0, "delta published");
    await sleep(60);
    expect(asked).toBe(0);
  });

  it("a session whose row has no writer claims it at dispatch and keeps it; an `open` the writer did not get is said again", async () => {
    const org = "tt-thread-feed-older";
    const { stub, fakes } = await computer(org);
    const { frames } = await host(org);
    const thread = { team: `T${org}`, channel: "C1", ts: "1.2" };
    const start = slackSpec(org, SESSION(1)) as any;
    start.session.surfaces = [{ id: "sf_1", kind: "slack", link: { slack: thread, client: null }, since: new Date().toISOString() }];
    await stub.start(start);
    const writer = "cd".repeat(32);
    const asked: unknown[][] = [];
    const opens: any[] = [];
    let refuse = 1;
    await inside(stub, (instance) => {
      const slack = instance.actors.slack();
      instance.actors.slack = () => ({ ...slack, threadWriter: async (...args: unknown[]) => (asked.push(args), writer) });
      instance.actors.threadWriter = (to: unknown) => ({
        open: async (input: unknown) => {
          expect(to).toBe(writer);
          if (refuse-- > 0) throw new Error("the writer is not reached");
          opens.push(input);
        },
        events: async () => undefined,
        deltas: async () => undefined,
        committed: async () => undefined,
      });
    });
    fakes.entries.push(entry("in_1"));
    await stub.drain(SESSION(1));
    await until(() => frames, (all) => all.some((frame) => frame.t === "api"), "the turn at the host: it waited for neither");
    const row = () => inside(stub, (_instance, state) => state.storage.sql.exec("SELECT thread_writer FROM sessions WHERE session_id = ?", SESSION(1)).one().thread_writer);
    await until(row, (id) => id === writer, "the id in the session's row");
    expect(asked).toEqual([[`T${org}:C1:1.2`, SESSION(1), expect.stringMatching(/^[0-9a-f]{64}$/)]]);
    // The first `open` failed: it is owed, and the alarm says it again.
    await until(() => opens, (all) => all.length === 1, "the owed open");
    expect(opens[0]).toMatchObject({ org, machine: org, session: SESSION(1), surface: { id: "sf_1", thread }, epoch: 3, seq: 7 });
    expect(opens[0].dispatched).toBe(await inside(stub, (instance) => Number(instance.setting("threadDispatched"))));
    expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM _owed WHERE call = 'thread.open'").one().n)).toBe(0);
  });

  it("an owed send that is held holds no other group's later call: the alarm runs it beside the held one, once, and does not spin", async () => {
    const org = "tt-owed-two-groups";
    const { stub, fakes } = await computer(org);
    const { frames } = await host(org);
    const [A, B] = [SESSION(1), SESSION(2)];
    const thread = { team: `T${org}`, channel: "C1", ts: "1.2" };
    await stub.start(spec(org, A));
    const start = slackSpec(org, B) as any;
    start.session.surfaces = [{ id: "sf_1", kind: "slack", link: { slack: thread, client: null }, since: new Date().toISOString() }];
    await stub.start(start);
    await until(() => inside(stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM alarms WHERE purpose = 'owed'").one().n), (n) => n === 0, "the starts' own owed calls done");
    const opens: unknown[] = [];
    const held = { reads: 0, passes: 0, release: () => {}, entries: [entry("in_a")] };
    let refuse = 1;
    await inside(stub, (instance) => {
      const slack = instance.actors.slack();
      instance.actors.slack = () => ({ ...slack, threadWriter: async () => "cd".repeat(32) });
      instance.actors.threadWriter = () => ({
        open: async (input: unknown) => {
          if (refuse-- > 0) throw new Error("the writer is not reached");
          opens.push(input);
        },
        events: async () => undefined,
        deltas: async () => undefined,
        committed: async () => undefined,
      });
      // A's SessionLog does not answer until released: its drain is a send that is held.
      const log = instance.actors.log();
      instance.actors.log = (id: string) =>
        id !== A
          ? log
          : {
              ...log,
              inbox: async () => {
                if (held.reads++ === 0) await new Promise<void>((resolve) => (held.release = resolve));
                return { entries: held.entries.slice(), epoch: 3, lastSeq: 7 };
              },
              delivered: async (id: string, outcome: DeliveredOutcome) => {
                fakes.delivered.push({ id, outcome });
                held.entries = held.entries.filter((entry) => entry.id !== id);
              },
            };
      const runOwed = instance.api.runOwed.bind(instance.api);
      instance.api.runOwed = (group?: string) => (group === undefined && held.passes++, runOwed(group));
      // Owed for a moment from now, so it is the alarm that sends it.
      instance.api.owe(A, { at: Date.now() + 50 });
    });
    await until(() => held.reads, (n) => n === 1, "A's drain, from the alarm, held");
    expect(held.passes).toBe(1);
    // B's turn: the writer refuses its `open`, which is owed a second from now in a group of its own.
    fakes.entries.push(entry("in_b"));
    await stub.drain(B);
    expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM _owed WHERE call = 'thread.open'").one().n)).toBe(1);
    await until(() => opens, (all) => all.length === 1, "B's owed open, while A is held");
    expect([held.reads, frames.filter((frame) => frame.t === "api" && frame.sessionId === A).length]).toEqual([1, 0]);
    // No spin: the alarm now waits for A's recovery deadline, and no pass is started meanwhile.
    await sleep(200);
    const passes = held.passes;
    expect(passes).toBeLessThanOrEqual(3);
    await sleep(300);
    expect(held.passes).toBe(passes);
    expect((await inside(stub, (_instance, state) => state.storage.getAlarm()))! - Date.now()).toBeGreaterThan(20_000);
    // Released in the object, as its SessionLog's answer would arrive.
    await inside(stub, () => held.release());
    await until(() => fakes.delivered, (all) => all.some((one) => one.id === "in_a"), "A, once released");
    await until(() => inside(stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM _owed").one().n), (n) => n === 0, "nothing owed");
    expect(frames.filter((frame) => frame.t === "api" && frame.sessionId === A).length).toBe(1);
    expect(fakes.delivered.filter((one) => one.id === "in_a").length).toBe(1);
    await until(() => inside(stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM alarms WHERE purpose = 'owed'").one().n), (n) => n === 0, "the owed purpose done");
  });

  it("an alarm arms what is not due yet before it waits for what is: an instance lost in a purpose leaves the owed call its alarm", async () => {
    const org = "tt-owed-armed-first";
    const { stub } = await computer(org);
    await host(org);
    await stub.start(spec(org, SESSION(1)));
    await until(() => inside(stub, (_instance, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM alarms WHERE purpose = 'owed'").one().n), (n) => n === 0, "the start's own owed call done");
    let release = () => {};
    const at = Date.now() + 5_000;
    const alarm = await inside(stub, async (instance, state) => {
      instance.api.owe(SESSION(1), { at });
      state.storage.sql.exec("INSERT INTO alarms (purpose, at) VALUES ('lifecycle', ?) ON CONFLICT(purpose) DO UPDATE SET at = excluded.at", Date.now() - 1);
      // The platform's alarm is spent when it fires; the lifecycle purpose then never returns (the instance is lost in it).
      await state.storage.deleteAlarm();
      instance.lifecycle.tick = () => new Promise<void>((resolve) => (release = resolve));
      void instance.alarm();
      return state.storage.getAlarm();
    });
    expect(alarm).toBe(at);
    // The lifecycle purpose is claimed, not gone: it is owed until its handler returns.
    expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT purpose, firing IS NOT NULL AS claimed FROM alarms WHERE purpose IN ('owed', 'lifecycle') ORDER BY purpose").toArray())).toEqual([{ purpose: "lifecycle", claimed: 1 }, { purpose: "owed", claimed: 0 }]);
    await inside(stub, () => release());
  });

  /** Two purposes due, lifecycle first, with stand-ins for their handlers; the platform's alarm spent, as when it fires. */
  async function dueWithLifecycleFirst(stub: Stub, second: "recover" | "billing") {
    const ran = { lifecycle: 0, second: 0, release: () => {}, fail: 0 };
    await inside(stub, async (instance, state) => {
      state.storage.sql.exec("DELETE FROM alarms");
      state.storage.sql.exec("INSERT INTO alarms (purpose, at) VALUES ('lifecycle', ?), (?, ?)", Date.now() - 2, second, Date.now() - 1);
      await state.storage.deleteAlarm();
      instance.lifecycle.tick = () => new Promise<void>((resolve) => ((ran.lifecycle += 1), (ran.release = resolve)));
      const handler = async () => {
        ran.second += 1;
        if (ran.fail > 0) throw new Error(`refused ${ran.fail--}`);
      };
      if (second === "recover") instance.api.recoverTick = handler;
      else instance.billingTick = handler;
    });
    return ran;
  }
  const rows = (stub: Stub, purposes: string) =>
    inside(stub, (_instance, state) => state.storage.sql.exec(`SELECT purpose, firing IS NOT NULL AS claimed, tries FROM alarms WHERE purpose IN (${purposes}) ORDER BY purpose`).toArray());

  it("an instance lost in the lifecycle purpose leaves it and the recover purpose behind it owed: the next instance runs both", async () => {
    const org = "tt-claims-lost";
    const { stub } = await computer(org);
    const ran = await dueWithLifecycleFirst(stub, "recover");
    const armed = await inside(stub, (instance, state) => {
      void instance.alarm(); // never returns: the instance is lost in the lifecycle purpose
      return state.storage.getAlarm();
    });
    // Both rows are still there, claimed, and the alarm comes back for them at the recovery deadline.
    expect([ran.lifecycle, ran.second]).toEqual([1, 0]);
    expect(await rows(stub, "'lifecycle', 'recover'")).toEqual([{ purpose: "lifecycle", claimed: 1, tries: 0 }, { purpose: "recover", claimed: 1, tries: 0 }]);
    expect(armed! - Date.now()).toBeGreaterThan(RECOVER_MS - 5_000);
    expect(armed! - Date.now()).toBeLessThanOrEqual(RECOVER_MS);
    // The next instance (nothing running in memory), at that deadline.
    await inside(stub, async (instance, state) => {
      instance.alarmRunning.clear();
      instance.lifecycle.tick = async () => void (ran.lifecycle += 1);
      state.storage.sql.exec("UPDATE alarms SET firing = firing - ?", RECOVER_MS);
      await instance.alarm();
    });
    expect([ran.lifecycle, ran.second]).toEqual([2, 1]);
    expect(await rows(stub, "'lifecycle', 'recover'")).toEqual([]);
  });

  it("a handler that outlives the recovery deadline in a live instance is not run again beside itself", async () => {
    const org = "tt-claims-long";
    const { stub } = await computer(org);
    const ran = await dueWithLifecycleFirst(stub, "billing");
    let held = () => {};
    await inside(stub, (instance) => {
      // Billing runs off the alarm's path, and here it also outlives the deadline.
      instance.billingTick = () => new Promise<void>((resolve) => ((ran.second += 1), (held = resolve)));
      instance.lifecycle.tick = async () => void (ran.lifecycle += 1);
      return instance.alarm();
    });
    expect([ran.lifecycle, ran.second]).toEqual([1, 1]);
    expect(await rows(stub, "'billing'")).toEqual([{ purpose: "billing", claimed: 1, tries: 0 }]);
    // Past the deadline, the alarm fires in the same instance: the claim is renewed, the handler is not started again.
    const armed = await inside(stub, async (instance, state) => {
      state.storage.sql.exec("UPDATE alarms SET firing = firing - ? WHERE purpose = 'billing'", RECOVER_MS + 1_000);
      await instance.alarm();
      return state.storage.getAlarm();
    });
    expect(ran.second).toBe(1);
    expect(await rows(stub, "'billing'")).toEqual([{ purpose: "billing", claimed: 1, tries: 0 }]);
    expect(armed! - Date.now()).toBeGreaterThan(RECOVER_MS - 5_000);
    // It returns: the row goes with it.
    await inside(stub, () => held());
    await until(() => rows(stub, "'billing'"), (all) => all.length === 0, "billing's claim ended");
  });

  it("a purpose that throws is due again later, each attempt logged, and holds no other purpose", async () => {
    const org = "tt-claims-throw";
    const { stub } = await computer(org);
    const ran = await dueWithLifecycleFirst(stub, "recover");
    ran.fail = 2;
    const logged: any[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((line: unknown) => void logged.push(JSON.parse(String(line))));
    try {
      const pass = () =>
        inside(stub, async (instance, state) => {
          instance.lifecycle.tick = async () => void (ran.lifecycle += 1);
          state.storage.sql.exec("UPDATE alarms SET at = ? WHERE purpose = 'recover'", Date.now() - 1);
          const before = Date.now();
          await instance.alarm();
          return (state.storage.sql.exec<{ at: number }>("SELECT at FROM alarms WHERE purpose = 'recover'").toArray()[0]?.at ?? before) - before;
        });
      const first = await pass();
      // Lifecycle, due with it, ran and is done; recover waits about a second.
      expect([ran.lifecycle, ran.second]).toEqual([1, 1]);
      expect(await rows(stub, "'lifecycle', 'recover'")).toEqual([{ purpose: "recover", claimed: 0, tries: 1 }]);
      expect(first).toBeGreaterThanOrEqual(1_000);
      expect(first).toBeLessThan(1_500);
      const second = await pass();
      expect(second).toBeGreaterThanOrEqual(2_000);
      expect(await rows(stub, "'recover'")).toEqual([{ purpose: "recover", claimed: 0, tries: 2 }]);
      await pass();
      expect(ran.second).toBe(3);
      expect(await rows(stub, "'recover'")).toEqual([]);
      expect(logged.filter((line) => line.event === "computer.alarm_failed").map((line) => [line.purpose, line.attempt, line.retry_in_ms >= 1_000])).toEqual([["recover", 1, true], ["recover", 2, true]]);
    } finally {
      error.mockRestore();
    }
  });

  it("a purpose set again while its handler runs keeps that time when the handler returns", async () => {
    const org = "tt-claims-again";
    const { stub } = await computer(org);
    const at = Date.now() + 60_000;
    await dueWithLifecycleFirst(stub, "recover");
    await inside(stub, async (instance) => {
      instance.lifecycle.tick = async () => {};
      instance.api.recoverTick = () => instance.schedule("recover", at);
      await instance.alarm();
    });
    expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT at, firing, again FROM alarms WHERE purpose = 'recover'").toArray())).toEqual([{ at, firing: null, again: 0 }]);
  });

  it("a due purpose nobody handles (a retired one's row) is dropped, not claimed for ever", async () => {
    const { stub } = await computer("tt-claims-unknown");
    await dueWithLifecycleFirst(stub, "recover");
    await inside(stub, async (instance, state) => {
      instance.lifecycle.tick = async () => {};
      state.storage.sql.exec("INSERT INTO alarms (purpose, at) VALUES ('retired-purpose', ?)", Date.now() - 5);
      await instance.alarm();
    });
    expect(await rows(stub, "'retired-purpose'")).toEqual([]);
  });

  it("a handler that set its purpose for later and then threw keeps that time", async () => {
    const { stub } = await computer("tt-claims-again-throw");
    const at = Date.now() + 60_000;
    await dueWithLifecycleFirst(stub, "recover");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await inside(stub, async (instance) => {
        instance.lifecycle.tick = async () => {};
        instance.api.recoverTick = async () => {
          await instance.schedule("recover", at);
          throw new Error("after the reschedule");
        };
        await instance.alarm();
      });
    } finally {
      error.mockRestore();
    }
    expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT at, firing, again, tries FROM alarms WHERE purpose = 'recover'").toArray())).toEqual([{ at, firing: null, again: 0, tries: 1 }]);
  });

  it("a handler that dropped its row, had it set afresh, and threw leaves the fresh row alone", async () => {
    const { stub } = await computer("tt-claims-fresh");
    const at = Date.now() + 60_000;
    await dueWithLifecycleFirst(stub, "recover");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await inside(stub, async (instance, state) => {
        instance.lifecycle.tick = async () => {};
        instance.api.recoverTick = async () => {
          state.storage.sql.exec("DELETE FROM alarms WHERE purpose = 'recover'");
          await instance.schedule("recover", at);
          throw new Error("after");
        };
        await instance.alarm();
      });
    } finally {
      error.mockRestore();
    }
    expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT at, firing, again, tries FROM alarms WHERE purpose = 'recover'").toArray())).toEqual([{ at, firing: null, again: 0, tries: 0 }]);
  });

  it("a lost instance's claim: set for later it is released, set for now it runs", async () => {
    const { stub } = await computer("tt-claims-lost-again");
    const ran = await dueWithLifecycleFirst(stub, "recover");
    const later = Date.now() + 60_000;
    await inside(stub, async (instance, state) => {
      instance.lifecycle.tick = async () => void (ran.lifecycle += 1);
      state.storage.sql.exec("UPDATE alarms SET firing = ?, again = 1, at = ? WHERE purpose = 'recover'", Date.now() - RECOVER_MS, later);
      state.storage.sql.exec("UPDATE alarms SET firing = ?, again = 1 WHERE purpose = 'lifecycle'", Date.now() - RECOVER_MS);
      await instance.alarm();
    });
    expect([ran.lifecycle, ran.second]).toEqual([1, 0]);
    expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT purpose, at, firing, again FROM alarms WHERE purpose IN ('recover','lifecycle')").toArray())).toEqual([{ purpose: "recover", at: later, firing: null, again: 0 }]);
  });

  it("a pool kick during a refill that finds nothing more runs the refill again", async () => {
    const { stub } = await computer("tt-claims-pool");
    let refills = 0;
    let release = (_: number | null) => {};
    await inside(stub, async (instance, state) => {
      state.storage.sql.exec("DELETE FROM alarms");
      state.storage.sql.exec("INSERT INTO alarms (purpose, at) VALUES ('pool', ?)", Date.now() - 1);
      instance.poolTable = () => ({ refill: () => new Promise<number | null>((resolve) => ((refills += 1), (release = resolve))) });
      void instance.alarm();
      await Promise.resolve();
      await instance.poolKick();
    });
    expect(refills).toBe(1);
    expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT firing IS NOT NULL AS claimed, again FROM alarms WHERE purpose = 'pool'").toArray())).toEqual([{ claimed: 1, again: 1 }]);
    // The refill returns with nothing more to do: the kick's row stays, and the alarm comes for it at once.
    await inside(stub, () => release(null));
    await until(() => refills, (count) => count === 2, "the kicked refill ran");
    await inside(stub, () => release(null));
    await until(() => rows(stub, "'pool'"), (all) => all.length === 0, "the pool's row went");
  });

  it("a claim held by a running handler never arms the alarm in the past on every pass", async () => {
    const { stub } = await computer("tt-claims-hot");
    const ran = await dueWithLifecycleFirst(stub, "billing");
    let held = () => {};
    const gaps: number[] = [];
    await inside(stub, async (instance, state) => {
      instance.billingTick = () => new Promise<void>((resolve) => ((ran.second += 1), (held = resolve)));
      instance.lifecycle.tick = async () => {};
      await instance.alarm();
      for (let pass = 0; pass < 3; pass += 1) {
        state.storage.sql.exec("UPDATE alarms SET firing = firing - ? WHERE purpose = 'billing'", RECOVER_MS + 5);
        await instance.schedule("idle", Date.now() + 3_600_000); // any arm from outside sees the stale deadline
        gaps.push((await state.storage.getAlarm())! - Date.now());
        await instance.alarm();
        gaps.push((await state.storage.getAlarm())! - Date.now());
      }
      held();
    });
    expect(ran.second).toBe(1);
    expect(gaps.filter((_, i) => i % 2 === 1).every((gap) => gap > RECOVER_MS - 5_000)).toBe(true);
  });

  it("an evicted instance's claims run in the next one, on the alarm it left armed", async () => {
    const { stub } = await computer("tt-claims-evicted");
    const ran = await dueWithLifecycleFirst(stub, "recover");
    const armed = await inside(stub, (instance, state) => {
      void instance.alarm(); // held in the lifecycle purpose
      return state.storage.getAlarm();
    });
    expect(ran.lifecycle).toBe(1);
    await evictDurableObject(stub);
    // The new instance: its own handlers, nothing running in memory, the same rows and the same alarm.
    const after = await inside(stub, async (instance, state) => {
      const before = [state.storage.sql.exec("SELECT purpose FROM alarms WHERE firing IS NOT NULL AND purpose IN ('lifecycle', 'recover') ORDER BY purpose").toArray(), await state.storage.getAlarm(), instance.alarmRunning.size];
      state.storage.sql.exec("UPDATE alarms SET firing = firing - ?", RECOVER_MS);
      await instance.alarm();
      return before;
    });
    expect(after).toEqual([[{ purpose: "lifecycle" }, { purpose: "recover" }], armed, 0]);
    expect(await rows(stub, "'lifecycle', 'recover'")).toEqual([]);
  });

  it("orders turns with the same log head across a rebuilt session row and a clock step back", async () => {
    const org = "tt-dispatch-clock";
    const { stub, fakes } = await computer(org);
    await host(org);
    const sid = SESSION(1);
    const start = slackSpec(org, sid) as any;
    const thread = { team: `T${org}`, channel: "C1", ts: "1.2" };
    start.session.surfaces = [{ id: "sf_1", kind: "slack", link: { slack: thread, client: null }, since: new Date().toISOString() }];
    const opens: { dispatched: number; head: number; turnId?: string }[] = [];
    const writer = "ab".repeat(32);
    const clock = Date.now() - 5_000;
    await inside(stub, (instance) => {
      instance.api.now = () => clock;
      instance.actors.threadWriter = () => ({ open: async (input: typeof opens[number]) => void opens.push(input) });
    });
    const startRow = async () => {
      await stub.start(start);
      await inside(stub, (_, state) => void state.storage.sql.exec("UPDATE sessions SET thread_writer = ? WHERE session_id = ?", writer, sid));
    };
    const turn = async (n: number) => {
      fakes.entries.push(entry(`tn_00000000000${n}`));
      await stub.drain(sid);
      await until(() => opens, (all) => all.length === n, "writer opened");
    };
    await startRow();
    await turn(1);
    await turn(2);
    await inside(stub, (instance, state) => {
      instance.api.now = () => clock - 1000;
      state.storage.sql.exec("DELETE FROM sessions WHERE session_id = ?", sid);
    });
    await startRow();
    await turn(3);
    expect(opens.map((o) => o.head)).toEqual([7, 7, 7]);
    expect(opens.map((o) => o.turnId)).toEqual(["tn_000000000001", "tn_000000000002", "tn_000000000003"]);
    expect(opens[1]!.dispatched).toBeGreaterThan(opens[0]!.dispatched);
    expect(opens[2]!.dispatched).toBeGreaterThan(opens[1]!.dispatched);
  });

  it("a runner row renamed for another session cannot pass its old writer to that session", async () => {
    const org = "tt-writer-rename";
    const { stub } = await computer(org);
    await stub.start(slackSpec(org, SESSION(1)));
    await inside(stub, (_, state) => void state.storage.sql.exec("UPDATE sessions SET thread_writer = ? WHERE session_id = ?", "ab".repeat(32), SESSION(1)));
    await stub.start(slackSpec(org, SESSION(2)));
    expect(await inside(stub, (_, state) => state.storage.sql.exec("SELECT thread_writer FROM sessions WHERE session_id = ?", SESSION(2)).one().thread_writer)).toBeNull();
  });

  it("asks the host to record what a surface could not show, and answers with the host's own code", async () => {
    const org = "tt-record-lost";
    const { stub, fakes } = await computer(org);
    const lost = { idempotencyKey: "card.1", params: { sessionId: SESSION(3), type: "delivery.failed" as const, data: { surfaceId: "sf_1", item: { kind: "card", id: "cd_1" }, code: "invalid_blocks" } } };
    // No host: nothing is sent and nothing wakes; the caller tries again.
    expect(await stub.record(lost)).toBe("computer_unavailable");
    expect(fakes.wakes).toBe(0);
    let answer: Record<string, unknown> = {};
    const { frames } = await host(org, 6, () => answer);
    const said = async (next: Record<string, unknown>) => {
      answer = next;
      const code = await stub.record(lost);
      return { frame: frames.findLast((f) => f.t === "api"), code };
    };
    const first = await said({ result: { seq: 7 } });
    expect(first.frame).toMatchObject({ sessionId: SESSION(3), method: "host.record", idempotencyKey: "card.1", params: lost.params, member: "platform" });
    expect(first.code).toBeUndefined();
    // An older host, and one that does not have the session: its code, unchanged.
    expect((await said({ error: { code: "invalid_request", message: "host.record is not a session writer's method", status: 400 } })).code).toBe("invalid_request");
    expect((await said({ error: { code: "session_not_found", message: "no such session", status: 404 } })).code).toBe("session_not_found");
  });

  it("takes the Slack actor's interactions as the presser, and forgets a person who left", async () => {
    const { stub } = await computer("tt-interact");
    await inside(stub, (instance) => {
      instance.put("slackSeen", "1");
      instance.put("slackLinked", "T0INTERACT");
      instance.seen = [];
      instance.secrets.open = async (actionId: string, triggerId: string, where: unknown) => void instance.seen.push({ actionId, triggerId, where });
      instance.secrets.submit = async (_view: unknown, userId: string) => ({ errors: { name: `no, ${userId}` } });
      instance.access.models.memberRemoved = async (userId: string) => void instance.seen.push({ left: userId });
    });
    const p = { org: "tt-interact", subject: "slack:T0INTERACT:U1", kind: "member", via: "slack", scopes: [], audiences: [], admin: false, credential: { id: "slack:T0INTERACT:U1", expiresAt: null } };
    const from = { user: { id: "U1" }, team: { id: "T0INTERACT" } };
    expect(await stub.interaction(p as never, { interaction: { ...from, type: "block_actions", trigger_id: "trig", actions: [{ action_id: "s:abc" }], channel: { id: "C1" } } })).toEqual({});
    expect(await stub.interaction(p as never, { interaction: { ...from, type: "view_submission", view: { callback_id: "secret" } } })).toEqual({ errors: { name: "no, U1" } });
    // Another workspace's interaction is not this Computer's.
    expect(await stub.interaction(p as never, { interaction: { ...from, team: { id: "T0OTHER" }, type: "view_submission", view: { callback_id: "secret" } } })).toEqual({});
    await stub.memberLeft("U1");
    expect(await inside(stub, (instance) => instance.seen)).toEqual([{ actionId: "s:abc", triggerId: "trig", where: { userId: "U1", channelId: "C1" } }, { left: "U1" }]);
  });

  it("hands the Slack actor its old install once: settings, people and links", async () => {
    const { stub } = await computer("tt-carry");
    await linkSlack(stub, "tt-carry", { teamId: "T1", teamName: "Acme", botUserId: "UBOT", botToken: "xoxb-old" });
    await inside(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO people (slack_user_id, dir, git_name, git_email, updated_at) VALUES ('U1', 'ann', 'Ann', 'ann@example.com', 1)");
    });
    const carry = await stub.slackCarry();
    expect(Object.keys(carry.settings).sort()).toEqual(["slackBotToken", "slackBotUserId", "slackTeamId", "slackTeamName"]);
    expect(carry.settings.slackBotToken).not.toBe("xoxb-old");
    expect(carry.people).toEqual([{ slack_user_id: "U1", dir: "ann", git_name: "Ann", git_email: "ann@example.com", updated_at: 1 }]);
    expect(carry.links).toEqual([]);
  });

  it("a host's hello stops the runner rows it no longer reports, so the recovery tick looks at them", async () => {
    const { stub } = await computer("tt-stale");
    const first = await host("tt-stale");
    await stub.start(spec("tt-stale", SESSION(1)));
    await stub.start(spec("tt-stale", SESSION(2)));
    await until(() => first.frames.filter((frame) => frame.t === "start"), (all) => all.length === 2, "start frames");
    const statuses = () => inside(stub, (_i, state) => Object.fromEntries([...state.storage.sql.exec<{ runner_key: string; status: string }>("SELECT runner_key, status FROM sessions")].map((row) => [row.runner_key, row.status])));
    const keys = Object.keys(await statuses());
    expect(keys).toHaveLength(2);
    // The old host left one runner busy and one idle, then went away.
    await inside(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE sessions SET status = 'busy' WHERE runner_key = ?", keys[0]);
      state.storage.sql.exec("UPDATE sessions SET status = 'idle' WHERE runner_key = ?", keys[1]);
    });
    first.socket.close(1000, "restart");
    await sleep(50);
    // The new host reports no runners: the busy row is stopped; the idle one is left as it was.
    await host("tt-stale");
    expect(await statuses()).toEqual({ [keys[0]!]: "stopped", [keys[1]!]: "idle" });
  });

  it("keeps the set `start` brings and the one Org's `changed` reads; a failed read of Org is left owed (design 022 3.1)", async () => {
    const { stub } = await computer("tt-surfaces");
    await host("tt-surfaces");
    const set = (id: string, kind: string) => [{ id, kind, link: { slack: null, client: null }, since: "2026-11-30T00:00:00.000Z" }];
    const base = spec("tt-surfaces", SESSION(1)) as { session: object };
    await stub.start({ ...base, session: { ...base.session, surfaces: set("sf_aaaaaaaaaaaaaaaa", "app") } } as never);
    const held = () => inside(stub, (_i, state) => JSON.parse(String(state.storage.sql.exec("SELECT surfaces FROM sessions WHERE session_id = ?", SESSION(1)).one().surfaces)));
    expect(await held()).toEqual(set("sf_aaaaaaaaaaaaaaaa", "app"));
    const org = (forHost: () => Promise<unknown>) => inside(stub, (instance) => void (instance.actors.org = () => ({ forHost, acceptMachine: async () => ({ accepted: true }) })));
    await org(async () => ({ sessions: [{ sessionId: SESSION(1), access: { owner: "usr_01hzy3v8k2m4n6p8q0r2s4t6v8", audience: "org", writers: "members" }, surfaces: set("sf_bbbbbbbbbbbbbbbb", "opc") }], admins: [], knowledge: null }));
    await stub.changed("org");
    expect(await held()).toEqual(set("sf_bbbbbbbbbbbbbbbb", "opc"));
    await org(async () => { throw new Error("Org is down"); });
    // Called in the object, not over RPC: a rejection crossing the stub is reported as uncaught here.
    await inside(stub, (instance) => expect(instance.changed("org")).rejects.toThrow("Org is down"));
    expect(await held()).toEqual(set("sf_bbbbbbbbbbbbbbbb", "opc"));
  });

  it("tells the host its Slack bot token is gone when Slack is unlinked", async () => {
    const { stub } = await computer("tt-unlink");
    const { frames } = await host("tt-unlink");
    await stub.changed("slack");
    // The fake Slack actor has no link: the credentials go again with the token emptied.
    const sent = await until(() => frames.filter((frame) => frame.t === "credentials"), (all) => all.length > 0, "credentials frame");
    expect(sent.at(-1).credentials).toMatchObject({ slackBotToken: "", slackBotUserId: "" });
  });

  it("hands Org the default access it held, once read, null where it held none", async () => {
    const { stub } = await computer("tt-access-carry");
    expect(await stub.accessCarry()).toEqual({ accessDefault: null, apiAccessDefault: null });
    await inside(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('accessDefault', 'owner'), ('apiAccessDefault', 'org')");
    });
    expect(await stub.accessCarry()).toEqual({ accessDefault: "owner", apiAccessDefault: "org" });
  });
});

describe("what a session does with repositories", () => {
  const joined = async (org: string, recordUses: (sessionId: string, uses: unknown[]) => Promise<void>) => {
    const { stub } = await computer(org);
    await inside(stub, (instance) => {
      const had = instance.actors.org();
      instance.actors.org = () => ({ ...had, recordUses });
      instance.account = () => ({
        listGitHubInstallations: async () => [{ id: 1, accountLogin: "acme", state: "active" }],
        mintGitHubInstallationToken: async () => ({ outcome: "minted", token: "ghs_x", expiresAt: inAnHour(), repositories: [{ id: 101, fullName: "acme/api" }] }),
      });
    });
    const h = await host(org, 9);
    await inside(stub, (instance, state) => {
      instance.put("repositories", JSON.stringify([{ id: 101, fullName: "acme/api", installationId: 1 }]));
      state.storage.sql.exec("INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, status, created_at, updated_at) VALUES ('api:one', ?, '', '', '', 'One', 'idle', 1, 1)", SID);
    });
    return h;
  };
  const SID = "cs_uses000000000one";

  it("is told to Org for its bot: a checkout and a token apart, each by the repository's id", async () => {
    const told: unknown[] = [];
    const { socket, frames } = await joined("org_uses", async (session, uses) => void told.push([session, ...uses]));
    socket.send(JSON.stringify({ t: "token", id: "k1", sessionId: SID, repos: ["acme/api"] }));
    await until(() => frames, (all) => all.some((f) => f.t === "token" && f.id === "k1"), "token");
    socket.send(JSON.stringify({ t: "checked-out", sessionId: SID, repos: ["Acme/API"] }));
    await until(() => told, (all) => all.length === 2, "uses");
    const entry = { kind: "repository", id: "101", label: "acme/api" };
    expect(told).toEqual([[SID, { ...entry, operation: "mint" }], [SID, { ...entry, operation: "checkout" }]]);
  });

  it("is not taken for a session that is not here", async () => {
    const told: unknown[] = [];
    const { socket } = await joined("org_uses_unknown", async (session) => void told.push(session));
    socket.send(JSON.stringify({ t: "checked-out", sessionId: "cs_uses00000nobody", repos: ["acme/api"] }));
    socket.send(JSON.stringify({ t: "checked-out", sessionId: SID, repos: ["acme/api"] }));
    await until(() => told, (all) => all.length > 0, "uses");
    expect(told).toEqual([SID]);
  });

  it("does not hold up or fail the token when it cannot be recorded", async () => {
    const { socket, frames } = await joined("org_uses_down", () => Promise.reject(new Error("Org is away")));
    socket.send(JSON.stringify({ t: "token", id: "k1", sessionId: SID, repos: ["acme/api"] }));
    await until(() => frames, (all) => all.some((f) => f.t === "token" && f.id === "k1"), "token");
    expect(frames.find((f) => f.t === "token")).toMatchObject({ result: { token: "ghs_x" } });
  });
});

/** Design 031 3.2, at the host's socket: the only place these are refused, as the host takes what it is given. */
describe("what a published bot's session is handed", () => {
  const [BOTS, PERSONS] = ["cs_keys000000000b0t", "cs_keys00000000pers"] as const;
  const OWNER = "usr_01owner";
  const joined = async (org: string, subjectOf: (id: string) => unknown = () => ({ kind: "bot", bot: "bot_a" }), features?: string[]) => {
    const { stub } = await computer(org);
    const mints: any[] = [];
    const revoked: string[] = [];
    const listed = [{ id: 101, fullName: "acme/api", installationId: 1 }, { id: 102, fullName: "acme/web", installationId: 1 }];
    await inside(stub, (instance) => {
      const had = instance.actors.org();
      instance.actors.org = () => ({ ...had, recordUses: async () => undefined, subjectOf: async (id: string) => subjectOf(id), ownerOfBot: async () => OWNER });
      instance.account = () => ({
        connectionsOfBots: async () => ({}),
        listGitHubInstallations: async () => [{ id: 1, accountLogin: "acme", state: "active" }],
        mintGitHubInstallationToken: async (input: unknown) => (mints.push(input), { outcome: "minted", token: "ghs_x", expiresAt: inAnHour() }),
      });
      instance.botTokens.deps.revoke = async (value: string) => revoked.push(value) > 0;
      for (const method of ["repositoryPushCredential", "threadMirrorPushCredential", "threadHistoryCredential"]) instance[method] = async () => ({ token: method, expiresAt: inAnHour() });
      instance.reach.refresh = async () => {
        instance.put("repositories", JSON.stringify(listed));
        return listed;
      };
    });
    const h = await host(org, 9);
    await inside(stub, (instance, state) => {
      instance.put("repositories", JSON.stringify(listed));
      for (const [key, id, bot] of [["api:bot", BOTS, "bot_a"], ["api:person", PERSONS, null]]) {
        state.storage.sql.exec("INSERT INTO sessions (runner_key, session_id, bot, team_id, channel_id, thread_ts, title, status, created_at, updated_at) VALUES (?, ?, ?, '', '', '', 'One', 'idle', 1, 1)", key, id, bot);
      }
    });
    let asked = 0;
    const token = async (sessionId: string | undefined, frame: Record<string, unknown> = {}) => {
      const id = `t${(asked += 1)}`;
      h.socket.send(JSON.stringify({ t: "token", id, ...(sessionId ? { sessionId } : {}), ...frame }));
      const answers = await until(() => h.frames, (all) => all.some((f) => f.t === "token" && f.id === id), "token");
      const { result, error } = answers.find((f) => f.t === "token" && f.id === id);
      return error ?? result?.error ?? result?.token;
    };
    /** The answer to a request a session makes of the platform through its host. */
    const ask = async (t: string, sessionId: string, req: unknown) => {
      const id = `a${(asked += 1)}`;
      h.socket.send(JSON.stringify({ t, id, sessionId, req }));
      return (await until(() => h.frames, (all) => all.some((f) => f.id === id), t)).find((f) => f.id === id);
    };
    // Said after `host` greeted, as a host that restarts does.
    if (features) {
      h.socket.send(JSON.stringify({ t: "hello", protocol: 9, hostId: org, version: "test", sessions: [], features }));
      await until(() => h.frames, (all) => all.filter((f) => f.t === "welcome").length > 1, "the second welcome");
    }
    return { stub, mints, revoked, token, ask, frames: h.frames, socket: h.socket };
  };

  it("is found for the platform by the repository's name: one it was given, with those rights, by its id", async () => {
    const { stub } = await joined("org_bot_reach");
    await stub.putBotRepository("bot_a", 101);
    await stub.putBotRepository("bot_b", 102, "write");
    const at = (repositoryId: number, bot = "bot_b") => ({ bot, installationId: 1, repositoryId });
    expect([await stub.repositoryForBot("bot_a", "Acme/API", "read"), await stub.repositoryForBot("bot_a", "acme/api", "write")]).toEqual([at(101, "bot_a"), null]);
    expect([await stub.repositoryForBot("bot_a", "acme/web", "read"), await stub.repositoryForBot("bot_a", "acme/none", "read")]).toEqual([null, null]);
    expect([await stub.repositoryForBot("bot_b", "acme/web", "write"), await stub.repositoryForBot("bot_b", "acme/web", "read")]).toEqual([at(102), at(102)]);
    await stub.removeBotRepository("bot_b", 102);
    expect(await stub.repositoryForBot("bot_b", "acme/web", "read")).toBeNull();
  });

  /** Design 034 section 2: `bot_a` has an App of its own in the GitHub account, which reaches less than the organization's. */
  it("is of the bot's own App once it has one, never of the organization's, and changes nothing for another bot", async () => {
    const { stub, mints, token } = await joined("org_bot_own_app");
    for (const bot of ["bot_a", "bot_b"]) for (const id of [101, 102]) await stub.putBotRepository(bot, id);
    expect(await token(BOTS, { repos: ["acme/api"] })).toBe("ghs_x");
    let state = "active";
    await inside(stub, (instance) => {
      const account = instance.account();
      const of = (id: number, own?: true) => ({ id, accountLogin: "acme", state: own ? state : "active", ...(own ? { own } : {}) });
      instance.account = () => ({ ...account, listGitHubInstallations: async (bot?: string) => [bot === "bot_a" ? of(2, true) : of(1)] });
      instance.put("repositories:bot_a", JSON.stringify([{ id: 101, fullName: "acme/api", installationId: 2 }]));
      instance.put("bot_relisted_at:bot_a", String(Date.now()));
    });

    // The token kept from before is another App's.
    expect(await token(BOTS, { repos: ["acme/api"] })).toBe("ghs_x");
    expect(mints.map((mint) => [mint.bot, mint.installationId])).toEqual([["bot_a", 1], ["bot_a", 2]]);
    expect(await token(BOTS, { repos: ["acme/web"] })).toBe("This bot was not given acme/web.");
    expect([await stub.repositoryForBot("bot_a", "acme/api", "read"), await stub.repositoryForBot("bot_a", "acme/web", "read")]).toEqual([{ bot: "bot_a", installationId: 2, repositoryId: 101 }, null]);
    expect(await stub.repositoryForBot("bot_b", "acme/web", "read")).toEqual({ bot: "bot_b", installationId: 1, repositoryId: 102 });

    state = "suspended";
    expect(await token(BOTS, { repos: ["acme/api"] })).toBe("This bot was not given acme/api.");
    expect(mints).toHaveLength(2);
  });

  it("is a read token on the bot's own repositories, and nothing for one it was not given", async () => {
    const { stub, mints, token } = await joined("org_bot_token");
    expect(await token(BOTS)).toMatch(/no repository/);
    expect(await stub.putBotRepository("bot_a", 999)).toBeNull();
    expect(await stub.putBotRepository("bot_a", 101)).toEqual({ id: 101, fullName: "acme/api" });
    await stub.putBotRepository("bot_b", 102);
    expect(await token(BOTS, { repos: ["acme/web"] })).toMatch(/not given acme\/web/);
    expect(mints).toEqual([]);
    for (const repos of [undefined, ["acme/api"], ["acme/api", "acme/web"]]) expect(await token(BOTS, { repos })).toBe("ghs_x");
    expect(mints).toEqual([{ bot: "bot_a", installationId: 1, permissionsUpTo: { contents: "read", metadata: "read" }, repositoryIds: [101] }]);
    await stub.removeBotRepository("bot_a", 101);
    expect(await token(BOTS, { repos: ["acme/api"] })).toMatch(/not given/);
    // A person's thread, on the same computer: as before.
    expect(await token(PERSONS, { repos: ["acme/web"] })).toBe("ghs_x");
    expect(mints.at(-1)).toMatchObject({ repositories: ["web"], permissionsUpTo: { contents: "write" } });
  });

  // The host keeps none of a bot's tokens, so what its owner changes holds from its next command.
  it("writes where the bot may, and a token out there ends when its repository is lowered or taken away", async () => {
    const { stub, mints, revoked, token, frames } = await joined("org_bot_writes");
    let made = 0;
    let meanwhile = (_instance: any): void => undefined;
    await inside(stub, (instance) => {
      const had = instance.account();
      instance.account = () => ({ ...had, mintGitHubInstallationToken: async (input: any) => {
        const value = `ghs_${(made += 1)}`;
        mints.push(input.permissionsUpTo);
        meanwhile(instance);
        return { outcome: "minted", token: value, expiresAt: inAnHour() };
      } });
    });
    const api = { repos: ["acme/api"] };
    await stub.putBotRepository("bot_a", 101, "write");
    await stub.putBotRepository("bot_a", 102);
    expect([await token(BOTS, api), await token(BOTS, api), await token(BOTS), await token(BOTS, { repos: ["acme/web"] })]).toEqual(["ghs_1", "ghs_1", "ghs_1", "ghs_2"]);
    const [read, write] = [{ contents: "read", metadata: "read" }, { contents: "write", pull_requests: "write", metadata: "read" }];
    expect(mints).toEqual([write, read]);
    for (const { result } of frames.filter((f) => f.t === "token")) expect(Date.parse(result.expiresAt) - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    expect(await inside(stub, (_i, state) => JSON.stringify([...state.storage.sql.exec("SELECT * FROM bot_tokens")]))).not.toContain("ghs_");

    await stub.putBotRepository("bot_a", 101, "read");
    expect(revoked).toEqual(["ghs_1"]);
    expect([await token(BOTS, api), mints.at(-1)]).toEqual(["ghs_3", read]);
    await stub.removeBotRepository("bot_a", 101);
    expect(revoked).toEqual(["ghs_1", "ghs_3"]);
    expect(await token(BOTS, api)).toMatch(/not given/);
    expect(await token(BOTS, { repos: ["acme/web"] })).toBe("ghs_2");

    // Taken away while GitHub makes one.
    await stub.putBotRepository("bot_a", 101, "write");
    meanwhile = (instance) => instance.botRepos.remove("bot_a", 101);
    expect(await token(BOTS, api)).toMatch(/just changed/);
    expect(revoked.at(-1)).toBe("ghs_4");
  });

  it("is lowered while GitHub no longer reaches the repository, and says when a token may still work", async () => {
    const { stub, mints, revoked, token } = await joined("org_bot_lowered");
    await stub.putBotRepository("bot_a", 101, "write");
    await token(BOTS);
    const reach = await inside(stub, (instance) => {
      const refresh = instance.reach.refresh;
      instance.reach.refresh = async () => { throw new Error("GitHub is away"); };
      instance.botTokens.deps.revoke = async (value: string) => (revoked.push(value), false);
      return () => (instance.reach.refresh = refresh);
    });
    expect(await stub.putBotRepository("bot_a", 101, "read")).toEqual({ id: 101, fullName: "acme/api", tokenOut: true });
    expect(revoked).toEqual(["ghs_x"]);
    reach();
    await token(BOTS);
    expect(mints.at(-1).permissionsUpTo).toEqual({ contents: "read", metadata: "read" });

    // One sealed with a key that is gone cannot be ended; one whose hour is over needs no ending.
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await inside(stub, (_i, state) => void state.storage.sql.exec("UPDATE bot_tokens SET sealed = 'x'"));
    expect(await stub.removeBotRepository("bot_a", 101)).toEqual({ tokenOut: true });
    // Nobody can ask GitHub to end that one again, so it is not kept: what is left is the one from before.
    expect(await inside(stub, (_i, state) => [...state.storage.sql.exec("SELECT owed, rights FROM bot_tokens")])).toEqual([{ owed: 1, rights: "write" }]);
    expect(warned.mock.calls.flat().join()).toContain('"reason":"sealed"');
    warned.mockRestore();
    await stub.putBotRepository("bot_a", 101);
    await token(BOTS);
    await inside(stub, (_i, state) => void state.storage.sql.exec("UPDATE bot_tokens SET expires_at = 1"));
    expect(await stub.removeBotRepository("bot_a", 101)).toEqual({});
  });

  it("is owed to GitHub until it says a token has ended, or the token's hour is over", async () => {
    const { stub, revoked, token } = await joined("org_bot_owed");
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const github = (up: boolean) => inside(stub, (instance) => void (instance.botTokens.deps.revoke = async (value: string) => (revoked.push(value), up)));
    /** The minute until the next try, over. */
    const later = () => inside(stub, async (instance, state) => {
      state.storage.sql.exec("UPDATE _owed SET at = 1 WHERE call = 'bot-tokens'");
      await instance.api.runOwed();
      return [...state.storage.sql.exec("SELECT tries FROM _owed WHERE call = 'bot-tokens'")].length;
    });
    const kept = () => inside(stub, (_i, state) => [...state.storage.sql.exec("SELECT owed FROM bot_tokens")].map((r: any) => r.owed));
    await stub.putBotRepository("bot_a", 101);
    await token(BOTS);
    await github(false);
    await stub.endBot("bot_a");
    expect([revoked.length, await kept()]).toEqual([1, [1]]);
    // Given to nobody meanwhile: one that asks is made another.
    await github(true);
    await token(BOTS);
    expect(await kept()).toEqual([1, 0]);
    await github(false);
    expect([await later(), revoked.length]).toEqual([1, 2]);
    await github(true);
    expect([await later(), revoked.length, await kept()]).toEqual([0, 3, [0]]);

    await github(false);
    await stub.removeBotRepository("bot_a", 101);
    await inside(stub, (_i, state) => void state.storage.sql.exec("UPDATE bot_tokens SET expires_at = 1"));
    expect([await later(), revoked.length, await kept()]).toEqual([0, 4, []]);
    warned.mockRestore();
  });

  it("is nothing for rights that are not known, and a repository given before there were rights is one to read", async () => {
    const { stub, mints, token } = await joined("org_bot_rights");
    await stub.putBotRepository("bot_a", 101, "write");
    await inside(stub, (_i, state) => void state.storage.sql.exec("UPDATE bot_repositories SET rights = 'admin'"));
    expect(await token(BOTS)).toMatch(/no repository/);
    expect(() => botPermissions("admin" as never)).toThrow();
    expect(mints).toEqual([]);

    expect(await inside(stub, (_i, state) => {
      const { sql } = state.storage;
      sql.exec("DROP TABLE bot_repositories");
      sql.exec("CREATE TABLE bot_repositories (bot TEXT NOT NULL, repo_id INTEGER NOT NULL, full_name TEXT NOT NULL, at INTEGER NOT NULL, folder TEXT NOT NULL DEFAULT '', PRIMARY KEY (bot, repo_id))");
      sql.exec("INSERT INTO bot_repositories (bot, repo_id, full_name, at, folder) VALUES ('bot_a', 101, 'acme/api', 1, 'api')");
      return new BotRepositories(sql).of("bot_a");
    })).toEqual([{ id: 101, fullName: "acme/api", folder: "api", rights: "read" }]);
  });

  it("is no push to memory, automations or threads, which a person's thread and the host itself still get", async () => {
    const { token } = await joined("org_bot_push");
    const kinds = { "memory-repo": "repositoryPushCredential", "automation-repo": "repositoryPushCredential", "thread-mirror": "threadMirrorPushCredential", "thread-history": "threadHistoryCredential" };
    for (const [kind, issuer] of Object.entries(kinds)) {
      expect(await token(BOTS, { kind }), kind).toMatch(/no access/);
      expect(await token(PERSONS, { kind }), kind).toBe(issuer);
      expect(await token(undefined, { kind }), kind).toBe(issuer);
    }
  });

  it("is for a folder that names its bot what the bot's session gets, and never more than reading where none is named", async () => {
    const subjects: Record<string, unknown> = { bot_a: { kind: "bot", bot: "bot_a" }, bot_b: { kind: "bot", bot: "bot_b" }, [BOTS]: { kind: "bot", bot: "bot_a" }, [PERSONS]: { kind: "owner" } };
    const { stub, mints, token } = await joined("org_bot_folder", (id) => subjects[id] ?? { kind: "none" }, ["published-bots"]);
    await stub.putBotRepository("bot_a", 101);
    expect(await token(undefined, { bot: "bot_a", repos: ["acme/api"] })).toBe("ghs_x");
    expect(await token(BOTS, { bot: "bot_a", repos: ["acme/api"] })).toBe("ghs_x");
    expect(mints).toEqual(Array(2).fill({ bot: "bot_a", installationId: 1, permissionsUpTo: { contents: "read", metadata: "read" }, repositoryIds: [101] }));
    expect(await token(undefined, { bot: "bot_a", repos: ["acme/web"] })).toMatch(/not given acme\/web/);
    expect(await token(undefined, { bot: "bot_b", repos: ["acme/api"] })).toMatch(/not given acme\/api/);
    // No such bot, a session that is no bot, another bot's session, a person's.
    for (const [session, bot] of [[undefined, "bot_gone"], [undefined, PERSONS], [undefined, BOTS], [BOTS, "bot_b"], [PERSONS, "bot_a"]] as const) {
      expect(await token(session, { bot, repos: ["acme/api"] }), `${session} ${bot}`).toMatch(/has ended/);
    }
    for (const kind of ["opencomputer", "automation-repo", "memory-repo", "thread-mirror", "thread-history"]) expect(await token(undefined, { bot: "bot_a", kind }), kind).toMatch(/names no session/);
    expect(mints).toHaveLength(2);

    // The host's own, naming neither: it reads. A person's session writes as before.
    expect(await token(undefined, { repos: ["acme/api"] })).toBe("ghs_x");
    expect(new Set(Object.values(mints.at(-1).permissionsUpTo))).toEqual(new Set(["read"]));
    for (const kind of ["opencomputer", "automation-repo"]) expect(await token(undefined, { kind }), kind).toMatch(/names no session/);
    expect(await token(undefined, { kind: "memory-repo" })).toBe("repositoryPushCredential");
    expect(await token(PERSONS, { repos: ["acme/web"] })).toBe("ghs_x");
    expect(mints.at(-1)).toMatchObject({ permissionsUpTo: { contents: "write" } });
  });

  it("is, on a host that runs no published bot, what the host itself always got", async () => {
    const { mints, token } = await joined("org_bot_old_host");
    expect(await token(undefined, { repos: ["acme/api"] })).toBe("ghs_x");
    expect(mints.at(-1)).toMatchObject({ permissionsUpTo: { contents: "write" } });
  });

  it("is a token again a minute after its repository's name changed, whatever a person's checkout asked", async () => {
    const { stub, token } = await joined("org_bot_renamed");
    await stub.putBotRepository("bot_a", 101);
    let listings = 0;
    const renamed = () => inside(stub, (instance) => {
      instance.put("repositories", JSON.stringify([{ id: 102, fullName: "acme/web", installationId: 1 }]));
      instance.reach.refresh = async () => (listings++, [{ id: 101, fullName: "acme/api-two", installationId: 1 }]);
    });
    await renamed();
    await inside(stub, (instance) => instance.put("named_relisted_at", String(Date.now())));
    expect(await token(BOTS, { repos: ["acme/api-two"] })).toBe("ghs_x");
    expect(await token(BOTS, { repos: ["acme/api-two"] })).not.toBe("ghs_x");
    expect(listings).toBe(1);
    await inside(stub, (instance) => instance.put("bot_relisted_at", String(Date.now() - 61_000)));
    expect(await token(BOTS, { repos: ["acme/api-two"] })).toBe("ghs_x");
  });

  it("is no connection, no preview and no secret, by the request or by a push, which a person's thread gets", async () => {
    const { stub, ask, frames } = await joined("org_bot_asks");
    for (const [t, req] of [["connection-request", { service: "linear", reason: "to read" }], ["preview", { port: 3000 }]] as const) {
      const text = async (id: string) => JSON.stringify(await ask(t, id, req));
      expect(await text(BOTS), t).toMatch(/not available to a published bot/);
      expect(await text(PERSONS), t).not.toMatch(/published bot|does not know/);
    }
    await inside(stub, async (instance, state) => {
      // A session with no row is nobody's, and gets neither what a person's does nor what a bot's does.
      expect(() => instance.personsOnly("api:gone", "A preview")).toThrow("does not know that session");
      expect(await instance.wiredRoute({ key: "api:gone", kind: "api", owner: {} })).toMatchObject({ refused: true, error: { status: 403 } });
      // Of the owner's own and the organization's; both threads are the owner's by their rows.
      state.storage.sql.exec("UPDATE sessions SET owner_id = 'U0OWNER'");
      await instance.secrets.put("workspace", "*", "SHARED", "shared-value", false, { id: "U0OWNER", surface: "slack" });
      const given = (key: string) => instance.api.deps.secretsFor(instance.api.rowByKey(key));
      expect(await given("api:person")).toMatchObject([{ name: "SHARED", value: "shared-value" }]);
      expect(await given("api:bot")).toEqual([]);
      await instance.pushSecrets({});
    });
    await until(() => frames, (all) => all.some((f) => f.t === "secrets"), "the push");
    expect(frames.filter((f) => f.t === "secrets").map((f) => f.sessionId)).toEqual([PERSONS]);
  });

  it("is a secret its owner gave the bot, from the next command of a session that runs, until it is taken off", async () => {
    const { stub, frames } = await joined("org_bot_secret");
    const sent = () => frames.filter((f) => f.t === "secrets").map((f) => [f.sessionId, f.secrets.map((s: any) => [s.name, s.value])]);
    const give = (value: string) => stub.putBotGrant({ bot: "bot_a", owner: "usr_a", kind: "secret", id: "STRIPE_KEY", secret: { value, file: false } });
    await stub.putBotGrant({ bot: "bot_b", owner: "usr_a", kind: "secret", id: "OTHER", secret: { value: "bs", file: false } });
    expect(await give("one")).toMatchObject({ grants: [{ id: "STRIPE_KEY" }], changes: [{ change: "added", kind: "secret", id: "STRIPE_KEY" }] });
    expect(await give("two")).toMatchObject({ changes: [{ change: "changed" }] });
    // A delivery that reads the list before the removal, and is sent after it.
    await inside(stub, async (instance) => {
      let went: any;
      const late = instance.api.withSecrets(instance.api.rowByKey("api:bot"), (set: any) => (went = set));
      const taken = instance.removeBotGrant({ bot: "bot_a", kind: "secret", id: "STRIPE_KEY" });
      await late;
      expect([went, (await taken).changes]).toMatchObject([{ secrets: [], secretsRev: instance.secrets.rev() }, [{ change: "removed" }]]);
    });
    await until(() => frames, () => sent().length >= 3, "the pushes");
    expect(sent()).toEqual([[BOTS, [["STRIPE_KEY", "one"]]], [BOTS, [["STRIPE_KEY", "two"]]], [BOTS, []]]);
    // Each set says how new it is, for the host to keep the newest whatever order a start sends them in.
    const revs = frames.filter((f) => f.t === "secrets").map((f) => f.secretsRev);
    expect(revs).toEqual([...new Set(revs)].sort((a, b) => a - b));
  });

  it("changes for a session whose runner is on its way up, though no report says it runs", async () => {
    const { stub, frames } = await joined("org_bot_secret_start");
    const sentAt = (ms: number) => inside(stub, (_i, state) => void state.storage.sql.exec("UPDATE sessions SET status = 'stopped', start_sent_at = ? WHERE bot IS NOT NULL", ms));
    const give = (value: string) => stub.putBotGrant({ bot: "bot_a", owner: "usr_a", kind: "secret", id: "STRIPE_KEY", secret: { value, file: false } });
    await sentAt(Date.now() - 11 * 60_000);
    await give("one");
    await sentAt(Date.now());
    await give("two");
    await until(() => frames, (all) => all.some((f) => f.t === "secrets"), "the push");
    expect(frames.filter((f) => f.t === "secrets").map((f) => f.secrets[0].value)).toEqual(["two"]);
  });

  // A removed secret stays in a person's session too, when its runner is still on its way up and is told nothing.
  it("a person's too: a secret set or taken off reaches their session while it starts, and not one whose start is long past", async () => {
    const { stub, frames } = await joined("org_person_secret_start");
    const pushed = (sentAt: number, value: string) => inside(stub, async (instance, state) => {
      state.storage.sql.exec("UPDATE sessions SET owner_id = 'U0OWNER', status = 'stopped', start_sent_at = ? WHERE bot IS NULL", sentAt);
      await instance.secrets.put("workspace", "*", "SHARED", value, false, { id: "U0OWNER", surface: "slack" });
      await instance.pushSecrets({});
    });
    await pushed(Date.now() - 11 * 60_000, "one");
    await pushed(Date.now(), "two");
    await until(() => frames, (all) => all.some((f) => f.t === "secrets"), "the push");
    expect(frames.filter((f) => f.t === "secrets").map((f) => [f.sessionId, f.secrets[0].value])).toEqual([[PERSONS, "two"]]);
  });

  it("is nothing once the bot takes no messages, or when Org cannot say", async () => {
    let answer = (): unknown => ({ kind: "none" });
    const { stub, mints, token } = await joined("org_bot_none", () => answer());
    await stub.putBotRepository("bot_a", 101);
    for (const kind of ["github", "opencomputer", "memory-repo"]) expect(await token(BOTS, { kind })).toMatch(/has ended/);
    // A helper's ask, in the name of the folder's last session, and one that names a session never here: not the host's own.
    expect(await token(BOTS, { bot: "bot_a", repos: ["acme/api"] })).toMatch(/has ended/);
    for (const more of [{}, { bot: "bot_a" }]) expect(await token("cs_keys00000000n0ne", { repos: ["acme/api"], ...more })).toMatch(/does not know that session/);
    // The frame's reader refuses that one first; a session with no row is nobody's, not the owner's, here too.
    for (const kind of ["github", "opencomputer"]) await inside(stub, (instance) => expect(instance.tokenFor({ t: "token", id: "t", sessionKey: "api:gone", kind, repos: ["acme/api"] }, false)).rejects.toThrow("has ended"));
    answer = () => { throw new Error("Org is away"); };
    expect(await token(BOTS)).toMatch(/Org is away/);
    expect(mints).toEqual([]);
    // A person's thread asks Org nothing.
    expect(await token(PERSONS)).toBe("ghs_x");
  });

  // `error` is what the host says of a runner that went without saying it stopped.
  it.each(["stopped", "error"])("is nothing once the session's runner is gone (%s), until a message starts it again, whose clones are fetched before its runner reports", async (gone) => {
    const { stub, mints, token } = await joined(`org_bot_${gone}`);
    await stub.putBotRepository("bot_a", 101);
    const reports = (key: string, status: string) => inside(stub, (instance) => instance.report({ key, status }));
    const sent = (ago = 0) => inside(stub, (instance, state) => {
      instance.api.startSent(instance.api.rowByKey("api:bot"));
      if (ago) state.storage.sql.exec("UPDATE sessions SET start_sent_at = start_sent_at - ?", ago);
    });
    const refused = async () => {
      for (const more of [{}, { kind: "opencomputer" }, { bot: "bot_a" }]) expect(await token(BOTS, more), JSON.stringify(more)).toMatch(/has ended/);
    };
    for (const key of ["api:bot", "api:person"]) await reports(key, gone);
    await refused();
    expect(mints).toEqual([]);
    expect(await token(PERSONS)).toBe("ghs_x");

    await sent();
    expect(await token(BOTS)).toBe("ghs_x");
    // The runner before it, whose end is told only now.
    await reports("api:bot", gone);
    expect(await token(BOTS)).toBe("ghs_x");
    // Its runner is up: from here its end is an end.
    await reports("api:bot", "idle");
    expect(await token(BOTS)).toBe("ghs_x");
    await reports("api:bot", gone);
    await refused();
    // A start of which nothing came.
    await sent(11 * 60_000);
    await refused();
  });

  it("is a key that says it is a person's only for a person's thread, whatever the host says of it", async () => {
    const { stub, token } = await joined("org_bot_key");
    const asked: unknown[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== "/internal/computer-keys") return new Response(null, { status: 404 });
      asked.push(await request.json());
      return Response.json({ key: "osb_s1_x", expiresAt: inAnHour() });
    });
    try {
      await inside(stub, (instance) => (instance.env = { ...instance.env, OPENCOMPUTER_APP_URL: "https://app.test", OC_MANAGED_CRED_HMAC_SECRET: "s" }));
      const kind = "opencomputer";
      expect(await token(BOTS, { kind })).toBe("osb_s1_x");
      expect(await token(BOTS, { kind, person: true, subject: { kind: "owner" } })).toBe("osb_s1_x");
      expect(await token(PERSONS, { kind })).toBe("osb_s1_x");
      expect(asked).toEqual([
        { org_id: "org_bot_key", session_key: BOTS },
        { org_id: "org_bot_key", session_key: BOTS },
        { org_id: "org_bot_key", session_key: PERSONS, person: true },
      ]);
      // The host itself, and a session this computer does not know, have no key at all.
      expect(await token(undefined, { kind, person: true })).not.toBe("osb_s1_x");
      expect(await token("cs_keys00000000n0ne", { kind, person: true })).not.toBe("osb_s1_x");
      expect(asked).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("is the organization's own model route where it has one, and not its owner's seat", async () => {
    const { stub } = await joined("org_bot_model");
    await inside(stub, async (instance, state) => {
      const session = { key: "api:bot", kind: "api", owner: { slackUserId: "U0OWNER" }, model: "claude-opus-5-6" };
      const sent: any[] = [];
      instance.send = (frame: unknown) => (sent.push(frame), true);
      instance.access.models.forDelivery = async () => { throw new Error("the owner's seat was asked"); };
      const kinds: Record<string, string> = {};
      instance.fallbacks.serving = async (provider: string) => (kinds[provider] ? { id: "f", value: `${provider}-value`, kind: kinds[provider], position: 0 } : undefined);
      instance.fallbacks.servingCodex = async () => (kinds.openai === "subscription" ? { id: "f", token: "openai-value", accountId: "acct" } : kinds.openai && "openai-value");
      instance.setting("accountId") ?? instance.set("accountId", "org_bot_model");
      instance.knownPlan = async () => ({ plan: "pro", known: true });
      const asked: unknown[] = [];
      instance.managedModel = async (_key: unknown, orgKey: unknown) => (asked.push(orgKey), { credentials: {}, fallback: false, route: { mode: "profile", profile: "openrouter", vars: { token: "x" }, key: "k" } });
      seats(instance, { [OWNER]: { claude: "ok", codex: "ok" } });
      instance.access.agents.view = () => ({ subscriptions: { claude: null, codex: null } });

      // Nothing connected: the platform's models. Then what the organization connected, a subscription like a key.
      // By the way every turn takes, which is where a bot's leaves a person's.
      expect(await instance.wiredRoute(session)).toMatchObject({ model: { profile: "openrouter" } });
      kinds.anthropic = "subscription";
      expect(await instance.routeBot(session)).toMatchObject({ model: { vars: { token: "anthropic-value" } } });
      kinds.anthropic = "api_key";
      expect(await instance.routeBot(session)).toMatchObject({ model: { vars: { token: "anthropic-value" } } });
      expect(asked).toEqual([null]);
      expect(sent.map((f) => [f.t, f.sessionKey])).toEqual(Array(3).fill(["model", "api:bot"]));

      // On a host that runs either, so that nothing is connected is what is refused.
      const host = instance.liveHost();
      instance.liveHost = () => ({ ...host, profiles: [...(host?.profiles ?? []), { name: "openai-key", harness: "codex" }, { name: "chatgpt", harness: "codex" }] });
      const gpt = { ...session, model: "gpt-6.3-astra" };
      const { harness } = instance.access.models;
      instance.access.models.harness = () => "codex";
      expect(await instance.routeBot(gpt)).toMatchObject({ refused: true, error: { status: 403, message: expect.stringMatching(/ChatGPT plan or OpenAI API key/) } });
      kinds.openai = "subscription";
      expect(await instance.routeBot(gpt)).toMatchObject({ model: { profile: "chatgpt", vars: { accountId: "acct" } } });
      kinds.openai = "api_key";
      expect(await instance.routeBot(gpt)).toMatchObject({ model: { profile: "openai-key" } });
      expect(sent.splice(3)).toHaveLength(2);
      instance.access.models.harness = harness;

      // Where billing refuses the organization, either lets a bot run, as it does a person's thread.
      instance.admission = async () => ({ deliver: false });
      const admitted = (bot: string | null) => instance.admitSpend({ sessionId: BOTS, key: "api:bot", model: session.model, originType: "api", bot });
      kinds.openai = kinds.anthropic = "subscription";
      expect([await admitted("cs_b"), await admitted(null)]).toEqual([true, true]);
      delete kinds.openai;
      delete kinds.anthropic;
      expect(await admitted("cs_b")).toEqual({ refused: expect.any(String) });

      // The organization keeps off the platform's models, and connected nothing of its own: no start.
      state.storage.sql.exec("CREATE TABLE IF NOT EXISTS model_policy (id INTEGER PRIMARY KEY, fallback TEXT)");
      state.storage.sql.exec("INSERT OR REPLACE INTO model_policy (id, fallback) VALUES (1, 'none')");
      expect(await instance.routeBot(session)).toMatchObject({ refused: true, error: { code: "model_unavailable" } });
      expect(sent).toHaveLength(3);

      expect(instance.liveSessions().map((s: { key: string }) => s.key)).not.toContain("api:bot");
    });
  });

  // Model access as the hosted build has it: whose plans there are, by member, and the seat each is served from.
  const seats = (instance: any, plans: Record<string, Partial<Record<"claude" | "codex", string>>>) => {
    const asked: string[] = [];
    let harness = "claude";
    const { models, agents } = instance.access;
    instance.userOf = (member: string) => (member.startsWith("usr_") ? member.replace("usr_", "user_") : null);
    agents.view = (user: string) => {
      const has = plans[user.replace("user_", "usr_")] ?? {};
      return { subscriptions: { claude: has.claude ? { health: has.claude } : null, codex: has.codex ? { health: has.codex } : null } };
    };
    models.setHarness = (_key: string, h: string) => void (harness = h);
    models.harness = () => harness;
    models.noteSent = () => undefined;
    models.forDelivery = async (_session: unknown, poster: string) => {
      asked.push(poster);
      return { reason: "subscription", route: { mode: "profile", profile: harness === "codex" ? "chatgpt" : "claude-oauth", vars: { token: `${poster}-${harness}` }, key: "s", owner: poster } };
    };
    return asked;
  };

  it.each([
    ["claude", "claude-opus-5-6", "anthropic"],
    ["codex", "gpt-6.3-astra", "openai"],
  ] as const)("is, on %s, what its organization has, then its owner's plan, and never a speaker's", async (harness, model, provider) => {
    const { stub } = await joined(`org_bot_plans_${harness}`);
    await inside(stub, async (instance, state) => {
      const SPEAKER = "usr_01speaker";
      const session = { key: "api:bot", kind: "api", owner: { slackUserId: "U0SPEAKER", userId: SPEAKER }, model };
      const plans: Record<string, Partial<Record<"claude" | "codex", string>>> = { [SPEAKER]: { claude: "ok", codex: "ok" } };
      const asked = seats(instance, plans);
      instance.send = () => true;
      instance.setting("accountId") ?? instance.put("accountId", "org_bot_plans");
      instance.knownPlan = async () => ({ plan: "pro", known: true });
      const host = instance.liveHost();
      let profiles = [{ name: "claude-oauth", harness: "claude" }, { name: "chatgpt", harness: "codex" }];
      instance.liveHost = () => ({ ...host, profiles });
      instance.managedModel = async () => ({ route: { mode: "profile", profile: "openrouter", vars: { token: "platform" }, key: "k" } });
      const other = provider === "openai" ? "anthropic" : "openai";
      let organization: string | undefined = provider;
      instance.fallbacks.serving = async (p: string) => (p === organization ? { id: "f", value: "sk-ant-oat01-org", kind: "subscription", position: 0 } : undefined);
      instance.fallbacks.servingCodex = async () => (organization === "openai" ? { id: "f", token: "sk-ant-oat01-org", accountId: "acct" } : undefined);
      let credits = true;
      instance.admission = async () => ({ deliver: credits });
      const row = { sessionId: BOTS, key: "api:bot", model, originType: "api", bot: "bot_a" };
      // The token its turn runs on, whose own plan the platform has it on, and whether the turn is admitted.
      const now = async (has: { credits: boolean }) => {
        credits = has.credits;
        const admitted = (await instance.admitSpend(row)) === true;
        const routed = await instance.wiredRoute(session, SPEAKER, "U0SPEAKER");
        const seat = [...state.storage.sql.exec("SELECT model_seat AS seat FROM sessions WHERE runner_key = 'api:bot'")][0]!.seat;
        return [routed.model?.vars.token ?? "refused", seat, admitted];
      };
      const seat = `web:${OWNER.replace("usr_", "user_")}`;
      const [organizations, owners, nobodys] = [["sk-ant-oat01-org", null, true], [`${seat}-${harness}`, OWNER, true], ["refused", null, false]];

      plans[OWNER] = { [harness]: "ok" };
      expect(await now({ credits: true })).toEqual(organizations);
      expect(await now({ credits: false })).toEqual(organizations);
      // Its plan is at its limit, or gone: its credits come next, which run Claude models only.
      organization = undefined;
      expect(await now({ credits: true })).toEqual(harness === "claude" ? ["platform", null, true] : owners);
      if (harness === "claude") expect(asked).toEqual([]);
      expect(await now({ credits: false })).toEqual(owners);
      organization = provider;
      expect(await now({ credits: false })).toEqual(organizations);
      // One its host cannot run is as good as none.
      const had = profiles;
      profiles = [];
      expect(await now({ credits: false })).toEqual(owners);
      profiles = had;
      // What it connected for the other kind of model runs none of this one's.
      organization = other;
      expect(await now({ credits: false })).toEqual(owners);
      for (const plan of [{ [harness]: "limited" }, { [harness === "claude" ? "codex" : "claude"]: "ok" }, {}]) {
        plans[OWNER] = plan;
        expect(await now({ credits: false })).toEqual(nobodys);
      }
      expect(new Set(asked)).toEqual(new Set([seat]));

      // Model access will not serve a plan that looked well, as where the organization lets members connect none.
      plans[OWNER] = { [harness]: "ok" };
      const { forDelivery } = instance.access.models;
      instance.access.models.forDelivery = async () => ({ reason: "policy_off", route: { mode: "profile", profile: "openrouter", vars: { token: "elsewhere" }, key: "k" } });
      expect((await now({ credits: false })).slice(0, 2)).toEqual(["refused", null]);
      instance.access.models.forDelivery = forDelivery;

      // The bot changed hands with its old owner's plan on record: the next turn is on the new one's, or none.
      expect(await now({ credits: false })).toEqual(owners);
      const org = instance.actors.org();
      const NEXT = "usr_01next";
      instance.actors.org = () => ({ ...org, ownerOfBot: async () => NEXT });
      expect(await now({ credits: false })).toEqual(nobodys);
      plans[NEXT] = { [harness]: "ok" };
      expect(await now({ credits: false })).toEqual([`web:user_01next-${harness}`, NEXT, true]);

      // The owner left: the bot takes no message, so it runs on nobody's.
      instance.actors.org = () => ({ ...org, ownerOfBot: async () => null });
      organization = provider;
      expect(await instance.wiredRoute(session)).toMatchObject({ refused: true, error: { message: "This bot is not taking messages." } });
    });
  });

  it("stays on its owner's plan while it runs, is refused when that ends, and is no session model access knows", async () => {
    const { stub, socket, frames } = await joined("org_bot_seat");
    const bots = () => frames.filter((f) => f.t === "model" && f.sessionId === BOTS).map((f) => f.model);
    const plans: Record<string, { claude: string }> = { [OWNER]: { claude: "ok" } };
    let token = "first";
    const denied: unknown[] = [];
    const seat = () => inside(stub, (_instance, state) => [...state.storage.sql.exec("SELECT model_seat AS seat FROM sessions WHERE runner_key = 'api:bot'")][0]!.seat);
    const turn = () => inside(stub, (instance) => instance.wiredRoute({ key: "api:bot", sessionId: BOTS, kind: "api", owner: { slackUserId: "U0SPEAKER" }, model: "claude-opus-5-6" }));
    await inside(stub, (instance) => {
      seats(instance, plans);
      instance.admission = async () => ({ deliver: false });
      const { models } = instance.access;
      models.forDelivery = async () => ({ reason: "subscription", route: { mode: "profile", profile: "anthropic", vars: { token }, key: "k" } });
      models.denied = async (owner: unknown) => void denied.push(owner);
      models.observed = async (o: { status: number }) => void (o.status === 429 && (plans[OWNER] = { claude: "limited" }));
    });
    await turn();
    expect(bots().map((m) => m.vars?.token)).toEqual(["first"]);
    expect(await seat()).toBe(OWNER);

    // What model access lists it moves by a person's rules, and names in its notices.
    await inside(stub, (instance, state) => {
      const [bot, own] = ["cs_00000000000000b0", "cs_00000000000000b1"];
      for (const [key, of] of [[bot, "bot_a"], [own, null]]) {
        state.storage.sql.exec(
          "INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, status, created_at, updated_at, owner_user_id, bot, model_seat) VALUES (?, ?, '', '', '', '', 'idle', 1, 1, ?, ?, NULL)",
          key, key, OWNER, of,
        );
      }
      expect(instance.liveSessions().map((s: { key: string }) => s.key)).toEqual([own]);
      expect(instance.modelSession(bot)).toBeUndefined();
    });

    // A renewed token reaches it; what a speaker's turn asked for does not cap its owner's plan.
    token = "renewed";
    socket.send(JSON.stringify({ t: "model-denied", sessionId: BOTS, model: "claude-opus-5-6", fallbackTo: "claude-haiku-5-5" }));
    socket.send(JSON.stringify({ t: "model-observed", sessionId: BOTS, key: "k", profile: "anthropic", status: 200 }));
    socket.send(JSON.stringify({ t: "model-observed", sessionId: BOTS, key: "k", profile: "anthropic", status: 401 }));
    await until(bots, (all) => all.length > 1, "the renewed token");
    expect(bots().map((m) => m.vars?.token)).toEqual(["first", "renewed"]);
    expect(denied).toEqual([undefined]);

    // A host that comes back may have lost it.
    socket.send(JSON.stringify({ t: "hello", protocol: 9, hostId: "org_bot_seat", version: "test", sessions: [] }));
    await until(bots, (all) => all.length > 2, "the route after a hello");
    expect(bots()[2]).toMatchObject({ vars: { token: "renewed" } });

    socket.send(JSON.stringify({ t: "model-observed", sessionId: BOTS, key: "k", profile: "anthropic", status: 429 }));
    await until(bots, (all) => all.length > 3, "the refusal");
    expect(bots()[3]).toEqual({ mode: "refuse", reason: expect.stringMatching(/^This bot has no model to run on: the plan it ran on/) });
    expect(await until(seat, (at) => at === null, "no seat")).toBeNull();

    // Its next turn looks again.
    expect(await turn()).toMatchObject({ refused: true });
    plans[OWNER] = { claude: "ok" };
    await turn();
    expect(bots().at(-1)).toMatchObject({ vars: { token: "renewed" } });

    // It changed hands while it runs: off the old owner's plan, and onto the new one's only by a turn.
    const NEXT = "usr_01next";
    plans[NEXT] = { claude: "ok" };
    const before = bots().length;
    await inside(stub, (instance) => {
      const org = instance.actors.org();
      instance.actors.org = () => ({ ...org, ownerOfBot: async () => NEXT });
      return instance.keepBotSeats();
    });
    await until(bots, (all) => all.length > before, "the refusal to the old owner's");
    expect(bots().at(-1)).toMatchObject({ mode: "refuse" });
    expect(await seat()).toBeNull();
  });
});
