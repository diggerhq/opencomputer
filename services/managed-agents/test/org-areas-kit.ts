// What the tests of areas, work and asks share (design 025, section 8.4): an Org with its schema,
// principals, and a mutation run in its own transaction.

import { env, runInDurableObject } from "cloudflare:test";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { platformPrincipal, type Principal } from "../src/auth/principal.js";
import type { EdgeFacts } from "../src/actors/org/contract.js";
import type { MutationOutcome } from "../src/actors/org/mutations/outcome.js";
import { runMutation } from "../src/actors/org/mutations/run.js";
import { STEPS } from "../src/actors/org/schema.js";
import { transact } from "../src/actors/org/tx.js";

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

export async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`areas-${seq}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, STEPS);
    sql.exec("UPDATE meta SET org = 'org_t'");
    try {
      return await fn(sql);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const base = { org: "org_t", admin: false, credential: { id: "c", expiresAt: null } };
export const member = (subject: string): Principal => ({
  ...base,
  subject,
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", `member:${subject}`],
});
export const agent = (session: string): Principal => ({ ...base, subject: session, session, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] });
export const PLATFORM = platformPrincipal("org_t");
export const A = member("usr_a");
export const B = member("usr_b");

export const T0 = Date.parse("2026-03-02T09:00:00Z");
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const iso = (ms: number): string => new Date(ms).toISOString();

/** One mutation in its own transaction, at `now`. */
export function run(sql: Sql, p: Principal, name: string, args: Record<string, unknown>, now: number = T0, edge: EdgeFacts = {}): MutationOutcome {
  return transact(sql, now, (tx) => runMutation(tx, p, name, args, edge));
}

/** An accepted mutation's value. */
export function ok<T = Record<string, unknown>>(out: MutationOutcome): T {
  if (!out.ok) throw new Error(`refused: ${out.code} ${out.reason} ${JSON.stringify(out)}`);
  return (out.value ?? {}) as T;
}

export const wk = (n: number): string => `wk_${String(n).padStart(16, "0")}`;
export const cs = (n: number): string => `cs_${String(n).padStart(16, "0")}`;

/** An area of `p`'s with its session, and the ids. */
export function area(sql: Sql, p: Principal, name: string, now: number = T0): { areaId: string; sessionId: string } {
  const { areaId } = ok<{ areaId: string }>(run(sql, p, "area.create", { name }, now));
  const { sessionId } = ok<{ sessionId: string }>(run(sql, p, "area.open", { areaId }, now));
  return { areaId, sessionId };
}

/** Work `n` started by `p` in an area. Its ids. */
export function work(sql: Sql, p: Principal, areaId: string | undefined, n: number, now: number = T0, more: Record<string, unknown> = {}): { workId: string; sessionId: string } {
  const out = ok<{ workId: string; sessionId: string }>(run(sql, p, "work.start", { ...(areaId ? { areaId } : {}), workId: wk(n), brief: `Do thing ${n}`, title: `Thing ${n}`, ...more }, now));
  return { workId: out.workId, sessionId: out.sessionId };
}

export const row = <T = Record<string, unknown>>(sql: Sql, table: string, id: string): T => sql.exec<Record<string, unknown>>(`SELECT * FROM ${table} WHERE id = ?`, id)[0] as T;

/** The turns owed to a session and not yet sent: their text and who they are from. */
export function turns(sql: Sql, sessionId: string): { input: string; by: string }[] {
  return sql
    .exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'SessionLog.accept' AND grp = ? ORDER BY n", sessionId)
    .map((r) => JSON.parse(r.body) as { kind: string; body: { input?: string }; principal?: Principal })
    .filter((b) => b.kind === "turn")
    .map((b) => ({ input: b.body.input ?? "", by: b.principal ? (b.principal.kind === "agent" ? `agent:${b.principal.session}` : `user:${b.principal.subject}`) : "platform" }));
}

export const ops = (sql: Sql): { id: string; name: string; by: string; work_id: string | null; area_id: string | null; why: string | null; inverse: string | null; undone_by: string | null }[] =>
  sql.exec("SELECT id, name, by, work_id, area_id, why, inverse, undone_by FROM op ORDER BY rowid");
export const occurrences = (sql: Sql): string[] => sql.exec<{ kind: string }>("SELECT kind FROM occurrence ORDER BY n").map((r) => r.kind);
