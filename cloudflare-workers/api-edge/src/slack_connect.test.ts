import { describe, expect, it } from "vitest";
import { runSlackConnectInvites, type SlackConnectEnv } from "./slack_connect";

// The cron's SQL runs against the real schema: the snapshot,
// then every migration statement it does not already contain, in node:sqlite (see agent_feedback.test.ts for why
// the builtins are reached this way).
interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}
interface DatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}
declare const process: { cwd(): string; getBuiltinModule(id: string): unknown };
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (path: string) => DatabaseSync };
const fs = process.getBuiltinModule("node:fs") as {
  readFileSync(path: string, enc: "utf8"): string;
  readdirSync(path: string): string[];
};

class Stmt {
  private params: unknown[] = [];
  constructor(private db: DatabaseSync, private sql: string) {}
  bind(...p: unknown[]): this {
    this.params = p;
    return this;
  }
  private args(): unknown[] {
    return this.params.map((v) => (v === undefined ? null : v));
  }
  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.args()) as T | undefined) ?? null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.args()) as T[] };
  }
  async run(): Promise<{ success: true; meta: object }> {
    this.db.prepare(this.sql).run(...this.args());
    return { success: true, meta: {} };
  }
}

function schemaDB(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  const root = process.cwd();
  db.exec(fs.readFileSync(`${root}/schema-snapshots/current_schema.sql`, "utf8"));
  for (const file of fs.readdirSync(`${root}/migrations`).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = fs.readFileSync(`${root}/migrations/${file}`, "utf8").replace(/^\s*--.*$/gm, "");
    for (const statement of sql.split(/;\s*$/m).filter((s) => s.trim())) {
      try {
        db.exec(statement);
      } catch (err) {
        if (!/already exists|duplicate column/.test(String(err))) throw err;
      }
    }
  }
  return db;
}

function d1(db: DatabaseSync): D1Database {
  return { prepare: (sql: string) => new Stmt(db, sql) } as unknown as D1Database;
}

const NOW = Date.UTC(2026, 9, 27, 12, 0, 0);
const SINCE = NOW / 1000 - 3600;

// A fake Slack: records every call; `errors` maps a method to the error it returns.
function fakeSlack(errors: Record<string, string | string[]> = {}, taken: string[] = []) {
  const calls: { method: string; params: Record<string, string> }[] = [];
  let n = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const method = url.split("/api/")[1];
    const params = Object.fromEntries(new URLSearchParams(String(init.body)));
    calls.push({ method, params });
    const e = errors[method];
    const err = Array.isArray(e) ? e.shift() : e;
    if (err === "429") return new Response("", { status: 429 });
    if (err) return Response.json({ ok: false, error: err });
    if (method === "conversations.create") {
      if (taken.includes(params.name)) return Response.json({ ok: false, error: "name_taken" });
      taken.push(params.name);
      return Response.json({ ok: true, channel: { id: `C${++n}`, name: params.name } });
    }
    if (method === "auth.test") return Response.json({ ok: true, user_id: "U1" });
    if (method === "conversations.inviteShared") return Response.json({ ok: true, invite_id: `I${n}` });
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl, methods: () => calls.map((c) => c.method) };
}

// blue's migrations 0001 + 0004.
function sessionsDB(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE session_creations (
    session_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL,
    countable INTEGER NOT NULL DEFAULT 1, exclusion_reason TEXT, outcome_at TEXT)`);
  return db;
}

// Each user owns org-<id>, which has run a session unless `active` is false.
function setup(users: [string, string, number?, boolean?][]) {
  const db = schemaDB();
  const sessions = sessionsDB();
  for (const [id, email, created, active] of users) {
    db.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").run(id, email, created ?? SINCE + 60);
    db.prepare(
      `INSERT INTO orgs (id, name, slug, plan, home_cell, owner_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'free', 'c1', ?, 0, 0)`,
    ).run(`org-${id}`, id, `org-${id}`, id);
    if (active !== false) addSession(sessions, `org-${id}`);
  }
  const env: SlackConnectEnv = {
    OPENCOMPUTER_DB: d1(db),
    SERVERLESS_AGENTS_DB: d1(sessions),
    SLACK_CONNECT_TOKEN: "xoxp-test",
    SLACK_CONNECT_SINCE: String(SINCE),
    SLACK_CONNECT_TEAM_USER_IDS: "U1,U2,U3",
  };
  const rows = () =>
    db.prepare("SELECT user_id, channel_name, channel_id, status, attempts, last_error FROM slack_connect_invites ORDER BY user_id").all() as {
      user_id: string; channel_name: string; channel_id: string | null; status: string; attempts: number; last_error: string | null;
    }[];
  return { db, sessions, env, rows };
}

let seq = 0;
function addSession(sessions: DatabaseSync, orgID: string, countable = 1, at = new Date(NOW - 60_000).toISOString()) {
  sessions
    .prepare("INSERT INTO session_creations (session_id, account_id, source, created_at, countable) VALUES (?, ?, 'web', ?, ?)")
    .run(`s${++seq}`, orgID, at, countable);
}

describe("runSlackConnectInvites", () => {

  it("puts colleagues in one channel and free-email users in their own", async () => {
    const { env, rows } = setup([
      ["u1", "jane@acme.com", SINCE + 1],
      ["u2", "bob@acme.com", SINCE + 2],
      ["u3", "acme@gmail.com", SINCE + 3],
    ]);
    const slack = fakeSlack();
    await runSlackConnectInvites(env, NOW, slack.fetchImpl);
    // Three creates: acme, then acme@gmail.com's opencomputer-acme (taken) and opencomputer-acme-2.
    expect(slack.methods().filter((m) => m === "conversations.create")).toHaveLength(3);
    expect(rows().map((r) => [r.user_id, r.channel_name, r.channel_id])).toEqual([
      ["u1", "opencomputer-acme", "C1"],
      ["u2", "opencomputer-acme", "C1"],
      ["u3", "opencomputer-acme-2", "C2"],
    ]);
  });
});
