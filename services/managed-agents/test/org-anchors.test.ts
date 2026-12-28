import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { type Principal } from "../src/auth/principal.js";
import type { MutateReply, MutateRequest } from "../src/actors/org/contract.js";
import { STEPS, addAnchors, completeFolded } from "../src/actors/org/schema.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { recordRevert } from "../src/actors/org/pulls.js";
import { feed, mutate } from "../src/actors/org/feed.js";

/** Anchors (design 026 5.1) and a mutation's `opId`, on a real Durable Object's storage. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T, steps = STEPS): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`anchors-${seq}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, steps);
    sql.exec("UPDATE meta SET org = 'org_t'");
    try {
      return await fn(sql);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const base = { org: "org_t", admin: false, credential: { id: "c", expiresAt: null } };
const A: Principal = {
  ...base,
  subject: "usr_a",
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", "member:usr_a"],
};
const agent = (session: string): Principal => ({ ...base, subject: session, session, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] });
const sid = (n: number) => `cs_${String(n).padStart(16, "0")}`;
const T = sid(1);

function seedThread(sql: Sql, id: string, lastSeq = 0): void {
  transact(sql, Date.now(), (tx) => {
    tx.addSession({ id, owner: "usr_a", origin: { type: "api", client: null, slack: null }, machine: "org_t", createdBy: "user:usr_a", summary: { ...emptySummary({}, "First words"), lastSeq } });
  });
}

let n = 0;
const send = (sql: Sql, p: Principal, name: string, args: Record<string, unknown>, more: Partial<MutateRequest> = {}): MutateReply => {
  n += 1;
  return mutate(sql, Date.now() + n, p, { name, args, ...more }, `${name}:${JSON.stringify(args)}`);
};
const ok = (r: MutateReply) => {
  expect(r).not.toHaveProperty("error");
  return r as { version: number; value?: unknown; opId?: string };
};
const one = (sql: Sql, query: string) => sql.exec<Record<string, unknown>>(query)[0]!;

describe("anchors: where an agent's call is in its own log", () => {
  it("a result stores the call that added it and when; its feed row says so", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, 12);
      ok(send(sql, agent(T), "result.add", { resultId: "res_0000000000000001", sid: T, kind: "pr", ref: "https://github.com/o/r/pull/1", title: "Fix" }, { anchor: { turn: "tn_2", call: "call_4", seq: 9 } }));
      const result = one(sql, "SELECT * FROM result");
      expect(result).toMatchObject({ at_seq: 9, at_call: "call_4", turn_id: "tn_2" });
      expect(result.created_at).toBeGreaterThan(0);
      const frame = feed(sql, Date.now(), A, {}) as { rows: { kind: string; [k: string]: unknown }[] };
      expect(frame.rows.find((row) => row.kind === "result")).toMatchObject({ atSeq: 9, atCall: "call_4", turnId: "tn_2", createdAt: expect.any(String) });
    });
  });

  it("without an anchor: the last sequence number Org knows of, and no call", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, 12);
      ok(send(sql, agent(T), "result.add", { resultId: "res_0000000000000001", sid: T, kind: "preview", ref: "https://example.com", title: "A link" }));
      expect(one(sql, "SELECT at_seq, at_call, turn_id FROM result")).toEqual({ at_seq: 12, at_call: null, turn_id: null });
    });
  });

  it("believes an anchor only of an agent, about its own session", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, 12);
      // The platform acting on the thread with an anchor: not this thread's log.
      ok(send(sql, { ...agent(T), kind: "platform", session: undefined } as Principal, "result.add", { resultId: "res_0000000000000001", sid: T, kind: "preview", ref: "https://example.com/1", title: "One" }, { anchor: { turn: "tn_x", call: "x", seq: 3 } }));
      expect(one(sql, "SELECT at_seq, at_call, turn_id FROM result")).toEqual({ at_seq: 12, at_call: null, turn_id: null });
      // A person's rename with one: the operation is at the last sequence number, with no call.
      const renamed = ok(send(sql, A, "thread.rename", { sid: T, title: "Billing" }, { anchor: { turn: "tn_x", call: "x", seq: 3 } }));
      expect(one(sql, `SELECT at_seq, at_call, turn_id FROM op WHERE id = '${renamed.opId}'`)).toEqual({ at_seq: 12, at_call: null, turn_id: null });
    });
  });

  it("a proposal on the agent's own thread stores the call; so does an operation on it", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, 12);
      ok(send(sql, agent(T), "proposal.create", { proposalId: "prp_0000000000000001", kind: "done", target: T, what: "Shipped" }, { anchor: { turn: "tn_2", call: "call_5", seq: 10 } }));
      expect(one(sql, "SELECT at_seq, at_call, turn_id FROM proposal")).toEqual({ at_seq: 10, at_call: "call_5", turn_id: "tn_2" });
      const op = transact(sql, Date.now(), (tx) => {
        tx.anchor = { session: T, turn: "tn_2", call: "call_6", seq: 11 };
        return tx.op({ by: `agent:${T}`, name: "thread.rename", args: {}, inverse: null, fields: {}, sessionId: T, audience: "org" });
      });
      expect(one(sql, `SELECT at_seq, at_call, turn_id FROM op WHERE id = '${op}'`)).toEqual({ at_seq: 11, at_call: "call_6", turn_id: "tn_2" });
    });
  });
});

describe("a mutation's reply names the operation it wrote", () => {
  it("opId is the op row's id, and undo takes it; a mutation that writes no operation has none", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, 3);
      const renamed = ok(send(sql, A, "thread.rename", { sid: T, title: "Billing" }));
      expect(one(sql, "SELECT id, at_seq, at_call FROM op")).toEqual({ id: renamed.opId, at_seq: 3, at_call: null });
      expect(ok(send(sql, A, "read.set", { sid: T, seq: 3 }))).not.toHaveProperty("opId");
      ok(send(sql, A, "undo", { opId: renamed.opId }));
      expect(one(sql, "SELECT title FROM session").title).not.toBe("Billing");
    });
  });
});

describe("results the platform adds", () => {
  it("the revert of a merge has its time and the last seq Org knows of", async () => {
    await withOrg((sql) => {
      seedThread(sql, T, 12);
      ok(send(sql, agent(T), "result.add", { resultId: "res_0000000000000001", sid: T, kind: "pr", ref: "https://github.com/o/r/pull/1", title: "Fix" }));
      const r = one(sql, "SELECT id, session_id, kind, ref, state, pull, audience FROM result") as never;
      const at = Date.now() + 5_000;
      transact(sql, at, (tx) => void recordRevert(tx, r, "user:usr_a", { number: 2, url: "https://github.com/o/r/pull/2", title: "Revert Fix", merged: false, why: null }));
      expect(one(sql, "SELECT created_at, at_seq, at_call, turn_id FROM result WHERE ref LIKE '%/pull/2'")).toEqual({ created_at: at, at_seq: 12, at_call: null, turn_id: null });
    });
  });
});

describe("the storage steps", () => {
  const columns = (sql: Sql, table: string) => sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);

  it("addAnchors gives a result from before its session's time, and may run again", async () => {
    await withOrg((sql) => {
      // The store of the build before anchors has none of the columns a thread's place went to: the session is written as that build wrote it.
      sql.exec(
        "INSERT INTO session (id, owner, origin, machine, created_at, created_by, summary, version, audience) VALUES (?, 'usr_a', ?, 'org_t', ?, 'user:usr_a', ?, 1, 'org')",
        T,
        JSON.stringify({ type: "api", client: null, slack: null }),
        Date.now(),
        JSON.stringify({ ...emptySummary({}, "First words"), lastSeq: 12 }),
      );
      const created = one(sql, "SELECT created_at FROM session").created_at;
      sql.exec("INSERT INTO result (id, session_id, kind, ref, title, version, audience) VALUES ('res_0000000000000001', ?, 'link', 'https://example.com', 'A link', 1, 'org')", T);
      addAnchors(sql);
      expect(one(sql, "SELECT created_at, at_seq, at_call FROM result")).toEqual({ created_at: created, at_seq: null, at_call: null });
      completeFolded(sql);
      addAnchors(sql);
      // A build from before this one, back after a rollback, writes a result without its time: the next wake gives it one.
      sql.exec("INSERT INTO result (id, session_id, kind, ref, title, version, audience) VALUES ('res_0000000000000002', ?, 'preview', 'https://web.example', 'web', 2, 'org')", T);
      completeFolded(sql);
      expect(sql.exec("SELECT id, created_at FROM result ORDER BY id")).toEqual([
        { id: "res_0000000000000001", created_at: created },
        { id: "res_0000000000000002", created_at: created },
      ]);
      for (const table of ["result", "proposal", "op"]) expect(columns(sql, table).filter((c) => c === "at_call" || c === "turn_id")).toEqual(["at_call", "turn_id"]);
    }, STEPS.slice(0, STEPS.indexOf(addAnchors)));
  });
});
