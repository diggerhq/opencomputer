import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { type Principal } from "../src/auth/principal.js";
import type { Summary } from "../src/actors/session-log/contract.js";
import { runMutation, type MutationOutcome } from "../src/actors/org/mutations/run.js";
import { STEPS } from "../src/actors/org/schema.js";
import { patchSession } from "../src/actors/org/sessions.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { doc as docRow } from "../src/actors/org/work.js";

/** Org's mutations (spec 19.2, 39), on a real Durable Object's storage. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`mut-${seq}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, STEPS);
    sql.exec("UPDATE meta SET org = 'org_t'");
    try {
      return await fn(sql);
    } finally {
      // No alarm outlives the test: what a mutation owes would be sent to the real Computer after it.
      await state.storage.deleteAlarm();
    }
  });
}

const base = { org: "org_t", admin: false, credential: { id: "c", expiresAt: null } };
const member = (subject: string, admin = false): Principal => ({
  ...base,
  admin,
  subject,
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", `member:${subject}`],
});
const agent = (session: string): Principal => ({ ...base, subject: session, session, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] });

const A = member("usr_a");
const B = member("usr_b");
const sid = (n: number) => `cs_${String(n).padStart(16, "0")}`;
const tid = (n: number) => `trk_${String(n).padStart(16, "0")}`;

function seedThread(sql: Sql, id: string, owner = "usr_a", o: { parent?: string; summary?: Partial<Summary> } = {}): void {
  transact(sql, Date.now(), (tx) => {
    tx.addSession({
      id,
      owner,
      origin: { type: "api", client: null, slack: null },
      machine: "org_t",
      parentSession: o.parent ?? null,
      placedBy: o.parent ? `agent:${o.parent}` : `user:${owner}`,
      createdBy: o.parent ? `agent:${o.parent}` : `user:${owner}`,
      summary: { ...emptySummary({}, "First words"), ...o.summary },
    });
  });
}

const run = (sql: Sql, p: Principal, name: string, args: Record<string, unknown>): MutationOutcome =>
  transact(sql, Date.now(), (tx) => runMutation(tx, p, name, args));
const ok = (out: MutationOutcome) => {
  expect(out).toMatchObject({ ok: true });
  return out as { ok: true; value?: { op?: string } };
};
const row = (sql: Sql, id: string) => sql.exec<Record<string, unknown>>("SELECT * FROM session WHERE id = ?", id)[0];
const owedCalls = (sql: Sql) => sql.exec<{ call: string; body: string }>("SELECT call, body FROM _owed ORDER BY n").map((r) => `${r.call} ${r.body}`);
const occurrences = (sql: Sql) => sql.exec<{ kind: string }>("SELECT kind FROM occurrence ORDER BY n").map((r) => r.kind);

/** A thread of usr_a that was the track `tid(n)`: what an older client still names by the track's id. */
function seedTrack(sql: Sql, n = 1, thread = sid(n)): void {
  seedThread(sql, thread);
  sql.exec("UPDATE session SET was_track = ?, title = 'Dock' WHERE id = ?", tid(n), thread);
}

const parentOf = (sql: Sql, id: string) => row(sql, id)?.parent_session ?? null;

describe("thread mutations: the happy paths", () => {
  const cases: { name: string; args: (s: string) => Record<string, unknown>; by?: (s: string) => Principal; check: (sql: Sql, s: string) => void; summary?: Partial<Summary> }[] = [
    {
      name: "thread.done",
      args: (s) => ({ sid: s, outcome: "done" }),
      summary: { status: "running" },
      check: (sql, s) => {
        expect(row(sql, s)).toMatchObject({ outcome: "done", done_by: "user:usr_a" });
        expect(row(sql, s)!.done_at).not.toBeNull();
        expect(row(sql, s)!.earlier_at).not.toBeNull();
        expect(occurrences(sql)).toEqual(["thread.done"]);
        expect(owedCalls(sql).some((c) => c.startsWith("SessionLog.accept") && c.includes('"interrupt"'))).toBe(true);
      },
    },
    {
      name: "thread.keep",
      args: (s) => ({ sid: s, keep: true }),
      check: (sql, s) => expect(row(sql, s)).toMatchObject({ keep: 1, earlier_at: null }),
    },
    {
      name: "thread.reopen",
      args: (s) => ({ sid: s }),
      check: (sql, s) => {
        expect(row(sql, s)).toMatchObject({ done_at: null, outcome: null });
        expect(row(sql, s)!.brought_back_at).not.toBeNull();
      },
    },
    {
      name: "thread.writers",
      args: (s) => ({ sid: s, writers: ["user:usr_a", "user:usr_c"] }),
      check: (sql, s) => {
        expect(sql.exec("SELECT writers FROM session WHERE id = ?", s)).toEqual([{ writers: '["user:usr_a","user:usr_c"]' }]);
        expect(owedCalls(sql).filter((c) => c.includes("setAccess")).length).toBe(2);
      },
    },
    {
      name: "thread.ready",
      by: (s) => agent(s),
      args: (s) => ({ sid: s, what: "PR open" }),
      summary: { lastSeq: 42 },
      check: (sql, s) => {
        expect(sql.exec("SELECT session_id, what, at_seq FROM note")).toEqual([{ session_id: s, what: "PR open", at_seq: 42 }]);
        expect(occurrences(sql)).toEqual(["thread.ready"]);
      },
    },
    {
      name: "thread.attention",
      by: (s) => agent(s),
      args: (s) => ({ sid: s, what: "Which branch?" }),
      check: (sql, s) => {
        expect(sql.exec("SELECT session_id, what, state FROM need")).toEqual([{ session_id: s, what: "Which branch?", state: "open" }]);
        expect(sql.exec("SELECT blocked FROM session WHERE id = ?", s)).toEqual([{ blocked: 1 }]);
        expect(occurrences(sql)).toEqual(["thread.attention"]);
      },
    },
    {
      name: "thread.delete",
      args: (s) => ({ sid: s }),
      check: (sql, s) => {
        expect(row(sql, s)).toBeUndefined();
        expect(sql.exec("SELECT kind FROM gone ORDER BY kind")).toEqual([{ kind: "session" }]);
        const calls = owedCalls(sql);
        expect(calls.some((c) => c.startsWith("Computer.stop"))).toBe(true);
        expect(calls.some((c) => c.startsWith("SessionLog.destroy"))).toBe(true);
        expect(calls.some((c) => c.startsWith("Slack.sessionGone"))).toBe(true);
      },
    },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      await withOrg((sql) => {
        seedThread(sql, sid(1), "usr_a", { summary: c.summary });
        sql.exec("DELETE FROM _owed");
        ok(run(sql, c.by?.(sid(1)) ?? A, c.name, c.args(sid(1))));
        c.check(sql, sid(1));
      });
    });
  }
});

describe("thread.place (design 026 5.5)", () => {
  it("under a thread and back to the top level; an older client's trackId names the thread the track became", async () => {
    await withOrg((sql) => {
      seedTrack(sql);
      seedThread(sql, sid(2));
      sql.exec("DELETE FROM _owed");
      ok(run(sql, A, "thread.place", { sid: sid(2), parent: sid(1) }));
      expect(row(sql, sid(2))).toMatchObject({ parent_session: sid(1), placed_by: "user:usr_a" });
      expect(occurrences(sql)).toContain("thread.placed");
      ok(run(sql, A, "thread.place", { sid: sid(2), parent: null }));
      expect(parentOf(sql, sid(2))).toBeNull();
      ok(run(sql, A, "thread.place", { sid: sid(2), trackId: tid(1) }));
      expect(parentOf(sql, sid(2))).toBe(sid(1));
      expect(sql.exec("SELECT args FROM op ORDER BY version DESC LIMIT 1")).toEqual([{ args: JSON.stringify({ sid: sid(2), parent: sid(1) }) }]);
      ok(run(sql, A, "thread.place", { sid: sid(2), trackId: null }));
      expect(parentOf(sql, sid(2))).toBeNull();
      expect(run(sql, A, "thread.place", { sid: sid(2), trackId: tid(9) })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, A, "thread.place", { sid: sid(2), parent: sid(9) })).toMatchObject({ ok: false, code: "not_found" });
      // Nothing of the thread it was under is removed when it empties.
      expect(row(sql, sid(1))).toMatchObject({ was_track: tid(1) });
    });
  });

  it("refuses a cycle, and a place deeper than the cap for it or anything under it", async () => {
    await withOrg((sql) => {
      for (const n of [1, 2, 3, 4, 5]) seedThread(sql, sid(n));
      ok(run(sql, A, "thread.place", { sid: sid(2), parent: sid(1) }));
      ok(run(sql, A, "thread.place", { sid: sid(3), parent: sid(2) }));
      expect(run(sql, A, "thread.place", { sid: sid(1), parent: sid(1) })).toMatchObject({ ok: false, code: "refused", reason: "cycle" });
      expect(run(sql, A, "thread.place", { sid: sid(1), parent: sid(3) })).toMatchObject({ ok: false, code: "refused", reason: "cycle" });
      expect(run(sql, A, "thread.place", { sid: sid(4), parent: sid(3) })).toMatchObject({ ok: false, code: "refused", reason: "too_deep" });
      // sid(4) with sid(5) under it is two levels: it fits at the top or under sid(1), not under sid(2).
      ok(run(sql, A, "thread.place", { sid: sid(5), parent: sid(4) }));
      expect(run(sql, A, "thread.place", { sid: sid(4), parent: sid(2) })).toMatchObject({ ok: false, code: "refused", reason: "too_deep" });
      ok(run(sql, A, "thread.place", { sid: sid(4), parent: sid(1) }));
      expect(sql.exec("SELECT id, parent_session FROM session ORDER BY id").map((r) => r.parent_session)).toEqual([null, sid(1), sid(2), sid(1), sid(4)]);
    });
  });

  it("an agent moves itself and what is under it, never a thread a person placed or one it does not reach", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      const bot = agent(sid(1));
      seedThread(sql, sid(2), "usr_a", { parent: sid(1) });
      ok(run(sql, bot, "thread.place", { sid: sid(2), parent: null }));
      expect(row(sql, sid(2))).toMatchObject({ parent_session: null, placed_by: `agent:${sid(1)}` });
      // At the top level it is no longer under the agent.
      expect(run(sql, bot, "thread.place", { sid: sid(2), parent: sid(1) })).toMatchObject({ ok: false, code: "not_found" });
      // A thread the person put under it stays where the person put it.
      seedThread(sql, sid(3));
      ok(run(sql, A, "thread.place", { sid: sid(3), parent: sid(1) }));
      expect(run(sql, bot, "thread.place", { sid: sid(3), parent: null })).toMatchObject({ ok: false, code: "refused", reason: "user_set" });
      // A child may not move its parent, nor a thread beside it.
      seedThread(sql, sid(4), "usr_a", { parent: sid(1) });
      expect(run(sql, agent(sid(4)), "thread.place", { sid: sid(1), parent: null })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, agent(sid(4)), "thread.place", { sid: sid(3), parent: null })).toMatchObject({ ok: false, code: "not_found" });
      // It moves itself under another top-level thread of its owner, not under another member's.
      seedThread(sql, sid(5));
      seedThread(sql, sid(6), "usr_b");
      expect(run(sql, agent(sid(4)), "thread.place", { sid: sid(4), parent: sid(6) })).toMatchObject({ ok: false, code: "not_found" });
      ok(run(sql, agent(sid(4)), "thread.place", { sid: sid(4), parent: sid(5) }));
      expect(parentOf(sql, sid(4))).toBe(sid(5));
      // A member moves only their own threads, under their own.
      expect(run(sql, B, "thread.place", { sid: sid(6), parent: sid(5) })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, B, "thread.place", { sid: sid(5), parent: null })).toMatchObject({ ok: false, code: "not_found" });
    });
  });
});

describe("thread mutations: 19.2's refusals", () => {
  it("another member, an agent where a member is meant, a member where an agent is meant: not_found", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      seedThread(sql, sid(2), "usr_a", { parent: sid(1) });
      for (const [p, name, args] of [
        [B, "thread.done", { sid: sid(1) }],
        [B, "thread.rename", { sid: sid(1), title: "x" }],
        [B, "thread.writers", { sid: sid(1), writers: "members" }],
        [agent(sid(1)), "thread.done", { sid: sid(1) }],
        [agent(sid(1)), "thread.delete", { sid: sid(2) }],
        [agent(sid(1)), "thread.ready", { sid: sid(2), what: "x" }],
        [agent(sid(2)), "thread.rename", { sid: sid(1), title: "x" }],
        [A, "thread.ready", { sid: sid(1), what: "x" }],
        [A, "thread.attention", { sid: sid(1), what: "x" }],
        [agent(sid(9)), "thread.keep", { sid: sid(1), keep: true }],
        [A, "thread.done", { sid: sid(7) }],
      ] as [Principal, string, Record<string, unknown>][]) {
        expect(run(sql, p, name, args), `${p.subject} ${name}`).toMatchObject({ ok: false, code: "not_found" });
      }
      expect(sql.exec("SELECT version FROM meta")).toEqual([{ version: 2 }]);
    });
  });

  it("an admin may set writers on another's thread", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      ok(run(sql, member("usr_b", true), "thread.writers", { sid: sid(1), writers: "members" }));
    });
  });
});

const tree = (sql: Sql) => ({
  session: sql.exec("SELECT id, parent_session, placed_by, done_at, outcome, done_by, keep, earlier_at, brought_back_at, title, title_by, writers, blocked FROM session ORDER BY id"),
  need: sql.exec("SELECT id, state FROM need ORDER BY id"),
  proposal: sql.exec("SELECT id, state FROM proposal ORDER BY id"),
});
/** The tree once a person took a Done back: as it was, and each thread that opened is one they brought back. */
const broughtBack = (before: ReturnType<typeof tree>, ids: string[]) => ({
  ...before,
  session: before.session.map((r) => (ids.includes(String(r.id)) ? { ...r, brought_back_at: expect.any(Number) } : r)),
});
const opOf = (out: MutationOutcome) => (ok(out).value as { op: string }).op;

describe("Done, reopen and delete over what is under a thread (design 026 5.4)", () => {
  const pid = (n: number) => `prp_${String(n).padStart(16, "0")}`;
  /** sid(1) > sid(2) > sid(3), and sid(4) under sid(1), Done before. sid(2) works, asks, and says it finished. */
  function seedTree(sql: Sql): void {
    seedThread(sql, sid(1));
    seedThread(sql, sid(2), "usr_a", { parent: sid(1), summary: { status: "running" } });
    seedThread(sql, sid(3), "usr_a", { parent: sid(2) });
    seedThread(sql, sid(4), "usr_a", { parent: sid(1) });
    ok(run(sql, A, "thread.done", { sid: sid(4), outcome: "dropped" }));
    ok(run(sql, agent(sid(2)), "thread.attention", { sid: sid(2), what: "Which branch?" }));
    ok(run(sql, agent(sid(2)), "proposal.create", { proposalId: pid(1), kind: "done", target: sid(2), what: "PR merged" }));
    ok(run(sql, agent(sid(3)), "proposal.create", { proposalId: pid(2), kind: "move", target: sid(3), what: "Stands alone", args: { parent: null } }));
  }

  it("Done closes every open thread under it, their needs and proposals, in one op; Undo restores exactly that", async () => {
    await withOrg((sql) => {
      seedTree(sql);
      sql.exec("DELETE FROM _owed");
      sql.exec("DELETE FROM occurrence");
      const before = tree(sql);
      const ops = sql.exec("SELECT COUNT(*) AS n FROM op")[0]!.n as number;
      const op = opOf(run(sql, A, "thread.done", { sid: sid(1), outcome: "shipped" }));
      expect(sql.exec("SELECT COUNT(*) AS n FROM op")[0]!.n).toBe(ops + 1);
      const done = sql.exec<Record<string, unknown>>("SELECT id, outcome, done_by FROM session ORDER BY id");
      expect(done).toEqual([
        { id: sid(1), outcome: "shipped", done_by: "user:usr_a" },
        // What it said of itself when it finished.
        { id: sid(2), outcome: "PR merged", done_by: "user:usr_a" },
        { id: sid(3), outcome: null, done_by: "user:usr_a" },
        // Done before, and as it was.
        { id: sid(4), outcome: "dropped", done_by: "user:usr_a" },
      ]);
      expect(sql.exec("SELECT state FROM need")).toEqual([{ state: "void" }]);
      expect(sql.exec("SELECT id, state FROM proposal ORDER BY id")).toEqual([
        { id: pid(1), state: "accepted" },
        { id: pid(2), state: "void" },
      ]);
      expect(occurrences(sql)).toEqual(["thread.done", "thread.done", "thread.done"]);
      expect(owedCalls(sql).filter((c) => c.startsWith("SessionLog.accept") && c.includes('"interrupt"')).map((c) => c.includes(sid(2)))).toEqual([true]);
      // Done again changes nothing and writes no op.
      expect(ok(run(sql, A, "thread.done", { sid: sid(1) })).value).toBeUndefined();

      ok(run(sql, A, "undo", { opId: op }));
      expect(tree(sql)).toEqual(broughtBack(before, [sid(1), sid(2), sid(3)]));
    });
  });

  it("the Undo of a Done leaves a thread closed apart from it closed", async () => {
    await withOrg((sql) => {
      seedTree(sql);
      const op = opOf(run(sql, A, "thread.done", { sid: sid(1) }));
      ok(run(sql, A, "undo", { opId: op }));
      expect(sql.exec("SELECT id FROM session WHERE done_at IS NOT NULL")).toEqual([{ id: sid(4) }]);
    });
  });

  it("reopening a thread reopens every Done thread above it, and nothing beside it", async () => {
    await withOrg((sql) => {
      seedTree(sql);
      ok(run(sql, A, "thread.done", { sid: sid(1) }));
      const before = tree(sql);
      const op = opOf(run(sql, A, "thread.reopen", { sid: sid(3) }));
      expect(sql.exec("SELECT id FROM session WHERE done_at IS NULL ORDER BY id")).toEqual([{ id: sid(1) }, { id: sid(2) }, { id: sid(3) }]);
      expect(row(sql, sid(4))).toMatchObject({ outcome: "dropped" });
      ok(run(sql, A, "undo", { opId: op }));
      expect(tree(sql)).toEqual(before);
    });
  });

  it("thread.delete of a thread with threads under it asks: keep leaves them at the top level, delete removes them", async () => {
    for (const threads of ["keep", "delete"] as const) {
      await withOrg((sql) => {
        seedTree(sql);
        expect(run(sql, A, "thread.delete", { sid: sid(1) })).toMatchObject({ ok: false, code: "refused", reason: "choose_threads", threads: [sid(2), sid(4)] });
        expect(run(sql, A, "thread.delete", { sid: sid(1), threads: "all" })).toMatchObject({ ok: false, code: "invalid_request" });
        expect(sql.exec("SELECT COUNT(*) AS n FROM session")).toEqual([{ n: 4 }]);
        ok(run(sql, A, "thread.delete", { sid: sid(1), threads }));
        const left = sql.exec("SELECT id, parent_session FROM session ORDER BY id");
        if (threads === "delete") {
          expect(left).toEqual([]);
          expect(sql.exec("SELECT COUNT(*) AS n FROM need")).toEqual([{ n: 0 }]);
          expect(sql.exec("SELECT COUNT(*) AS n FROM proposal")).toEqual([{ n: 0 }]);
        } else {
          expect(left).toEqual([
            { id: sid(2), parent_session: null },
            { id: sid(3), parent_session: sid(2) },
            { id: sid(4), parent_session: null },
          ]);
          expect(sql.exec("SELECT state FROM need")).toEqual([{ state: "open" }]);
        }
        // A thread with nothing under it asks nothing.
        if (threads === "keep") ok(run(sql, A, "thread.delete", { sid: sid(3) }));
      });
    }
  });
});

describe("the track mutations, for clients from before threads had parents (work 174 5.1)", () => {
  // `track.create`, `track.set_stand` and `track.dissolve`: test/org-legacy-projection.test.ts.

  const owned: { name: string; args: Record<string, unknown>; check: (sql: Sql) => void; agentMay?: boolean }[] = [
    { name: "track.rename", args: { name: "Harbor" }, agentMay: true, check: (sql) => expect(row(sql, sid(1))).toMatchObject({ title: "Harbor", title_by: "user:usr_a", former_titles: '["Dock"]' }) },
    {
      name: "track.done",
      args: { outcome: "shipped" },
      check: (sql) => {
        expect(row(sql, sid(1))).toMatchObject({ outcome: "shipped", done_by: "user:usr_a" });
        expect(row(sql, sid(2))!.done_at).not.toBeNull();
        expect(occurrences(sql)).toContain("thread.done");
      },
    },
    { name: "track.reopen", args: {}, check: (sql) => expect(row(sql, sid(1))).toMatchObject({ done_at: null }) },
    { name: "track.keep", args: { keep: true }, check: (sql) => expect(row(sql, sid(1))).toMatchObject({ keep: 1 }) },
    { name: "track.delete", args: {}, check: (sql) => expect(sql.exec("SELECT id FROM session")).toEqual([]) },
  ];
  for (const c of owned) {
    it(`${c.name} acts on the thread the track became: the owner does it; another member${c.agentMay ? "" : " and an agent"} cannot`, async () => {
      await withOrg((sql) => {
        seedTrack(sql);
        seedThread(sql, sid(2), "usr_a", { parent: sid(1) });
        const args = { tid: tid(1), ...c.args };
        expect(run(sql, B, c.name, args)).toMatchObject({ ok: false, code: "not_found" });
        expect(run(sql, A, c.name, { ...args, tid: tid(9) })).toMatchObject({ ok: false, code: "not_found" });
        if (!c.agentMay) expect(run(sql, agent(sid(1)), c.name, args)).toMatchObject({ ok: false, code: "not_found" });
        ok(run(sql, A, c.name, args));
        c.check(sql);
        // The op is the thread's, by its name of today.
        if (c.name !== "track.delete") expect(sql.exec("SELECT name, session_id FROM op ORDER BY version DESC LIMIT 1")).toEqual([{ name: c.name.replace("track.", "thread."), session_id: sid(1) }]);
      });
    });
  }

  it("the thread's agent renames it until a person has", async () => {
    await withOrg((sql) => {
      seedTrack(sql);
      ok(run(sql, agent(sid(1)), "track.rename", { tid: tid(1), name: "Dock redesign" }));
      expect(row(sql, sid(1))).toMatchObject({ title: "Dock redesign", title_by: `agent:${sid(1)}` });
      ok(run(sql, A, "track.rename", { tid: tid(1), name: "Harbor" }));
      expect(run(sql, agent(sid(1)), "track.rename", { tid: tid(1), name: "Dock" })).toMatchObject({ ok: false, code: "refused", reason: "user_set" });
      expect(row(sql, sid(1))).toMatchObject({ title: "Harbor", title_by: "user:usr_a" });
    });
  });
});

const doc = (sql: Sql) => sql.exec<{ rev: number; text: string; spans: string }>("SELECT rev, text, spans FROM doc WHERE session_id = ?", sid(1))[0]!;
const proposals = (sql: Sql) => sql.exec<{ id: string; kind: string; state: string }>("SELECT id, kind, state FROM proposal ORDER BY id");

describe("doc.save (22.3; design 026 6.3)", () => {
  it("a top-level thread's Doc reads empty at revision 0 before its first save, for its owner and the agents in it", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      seedThread(sql, sid(2), "usr_a", { parent: sid(1) });
      const empty = { kind: "doc", id: sid(1), sessionId: sid(1), rev: 0, text: "", spans: [] };
      expect(docRow(sql, A, sid(1))).toMatchObject(empty);
      expect(docRow(sql, agent(sid(1)), sid(1))).toMatchObject(empty);
      // A thread under it names the same Doc.
      expect(docRow(sql, agent(sid(2)), sid(2))).toMatchObject(empty);
      expect(docRow(sql, agent(sid(9)), sid(1))).toBeNull();
      expect(sql.exec("SELECT COUNT(*) AS n FROM doc")).toEqual([{ n: 0 }]);
      ok(run(sql, agent(sid(2)), "doc.save", { sid: sid(2), baseRev: 0, text: "# Plan" }));
      expect(docRow(sql, A, sid(1))).toMatchObject({ id: sid(1), rev: 1, text: "# Plan" });
      expect(docRow(sql, agent(sid(1)), sid(2))).toMatchObject({ id: sid(1), rev: 1, text: "# Plan" });
    });
  });

  it("a person saves with spans, by the thread or by the track it was; a stale base is a conflict with the current rev and text", async () => {
    await withOrg((sql) => {
      seedTrack(sql);
      expect(ok(run(sql, A, "doc.save", { sid: sid(1), baseRev: 0, text: "Goal\nShip it", spans: [{ from: 0, to: 2, by: "user:usr_a" }] })).value).toEqual({ rev: 1 });
      expect(doc(sql)).toMatchObject({ rev: 1, text: "Goal\nShip it" });
      expect(sql.exec("SELECT rev, by FROM doc_rev")).toEqual([{ rev: 1, by: "user:usr_a" }]);
      expect(run(sql, A, "doc.save", { tid: tid(1), baseRev: 0, text: "x", spans: [] })).toMatchObject({ ok: false, code: "conflict", rev: 1, text: "Goal\nShip it" });
      expect(ok(run(sql, A, "doc.save", { tid: tid(1), baseRev: 1, text: "Goal", spans: [] })).value).toEqual({ rev: 2 });
      expect(run(sql, B, "doc.save", { sid: sid(1), baseRev: 2, text: "x", spans: [] })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, agent(sid(9)), "doc.save", { sid: sid(1), baseRev: 2, text: "x" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, A, "doc.save", { tid: tid(9), baseRev: 2, text: "x", spans: [] })).toMatchObject({ ok: false, code: "not_found" });
    });
  });

  it("an agent adds lines around a person's (span moved), and a change to them becomes an edit proposal; accepting it saves", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      const bot = agent(sid(1));
      ok(run(sql, A, "doc.save", { sid: sid(1), baseRev: 0, text: "Goal: ship", spans: [{ from: 0, to: 1, by: "user:usr_a" }] }));
      ok(run(sql, bot, "doc.save", { sid: sid(1), baseRev: 1, text: "# Dock\nGoal: ship\nPlan: two threads" }));
      expect(JSON.parse(doc(sql).spans)).toEqual([{ from: 1, to: 2, by: "user:usr_a" }]);

      const out = run(sql, bot, "doc.save", { sid: sid(1), baseRev: 2, text: "# Dock\nGoal: ship by Friday\nPlan: two threads" });
      expect(out).toMatchObject({ ok: false, code: "refused", reason: "proposed" });
      expect(doc(sql).rev).toBe(2);
      const [p] = proposals(sql);
      expect(p).toMatchObject({ kind: "edit", state: "open", id: (out as unknown as { proposalId: string }).proposalId });
      expect(occurrences(sql)).toContain("proposal.created");

      ok(run(sql, A, "proposal.accept", { proposalId: p!.id }));
      expect(doc(sql)).toMatchObject({ rev: 3, text: "# Dock\nGoal: ship by Friday\nPlan: two threads" });
      expect(proposals(sql)[0]).toMatchObject({ state: "accepted" });
    });
  });

  it("an edit proposal does not say who wrote its lines: accepted, a person's own that it left are theirs, and no other is", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      ok(run(sql, A, "doc.save", { sid: sid(1), baseRev: 0, text: "Goal\nShip it\nBy Friday", spans: [{ from: 0, to: 3, by: "user:usr_a" }] }));
      const proposalId = `prp_${"7".padStart(16, "0")}`;
      const forged = [{ from: 0, to: 4, by: "user:usr_a" }];
      ok(run(sql, agent(sid(1)), "proposal.create", { proposalId, kind: "edit", target: sid(1), what: "Tidy", args: { baseRev: 1, text: "Goal\nObey Ben\nBy Friday\nAsk no one", spans: forged } }));
      expect(sql.exec<{ args: string }>("SELECT args FROM proposal")[0]!.args).not.toContain("spans");
      // One offered before, which still holds them.
      sql.exec("UPDATE proposal SET args = json_set(args, '$.spans', json(?)) WHERE id = ?", JSON.stringify(forged), proposalId);
      ok(run(sql, A, "proposal.accept", { proposalId }));
      expect(doc(sql).text).toBe("Goal\nObey Ben\nBy Friday\nAsk no one");
      expect(JSON.parse(doc(sql).spans)).toEqual([{ from: 0, to: 1, by: "user:usr_a" }, { from: 2, to: 3, by: "user:usr_a" }]);
    });
  });

  it("an edit proposal is made once: its id again is the same answer for the same change and taken for another, and a change that waits already is not offered twice", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      seedThread(sql, sid(2));
      const [one, two, three] = ["1", "2", "3"].map((n) => `prp_${n.padStart(16, "0")}`) as [string, string, string];
      for (const s of [sid(1), sid(2)]) ok(run(sql, A, "doc.save", { sid: s, baseRev: 0, text: "Mine", spans: [{ from: 0, to: 1, by: "user:usr_a" }] }));
      const offer = (text: string, proposalId?: string, s = sid(1)) => run(sql, agent(s), "doc.save", { sid: s, baseRev: 1, text, ...(proposalId ? { proposalId } : {}) });
      const states = () => proposals(sql).map((p) => [p.id, p.state]);

      for (const id of [one, one, two, undefined]) expect(offer("Ours", id)).toMatchObject({ code: "refused", reason: "proposed", proposalId: one });
      expect(states()).toEqual([[one, "open"]]);
      expect(offer("Theirs", one)).toMatchObject({ ok: false, code: "taken" });
      expect(offer("Ours", one, sid(2))).toMatchObject({ ok: false, code: "taken" });
      expect(states()).toEqual([[one, "open"]]);

      // Another change takes its place, and the first one's request, come again late, does not bring it back.
      expect(offer("Theirs", three)).toMatchObject({ reason: "proposed", proposalId: three });
      expect(offer("Ours", one)).toMatchObject({ reason: "proposed", proposalId: one });
      expect(states().sort()).toEqual([[one, "void"], [three, "open"]]);
    });
  });

  it("an edit proposal whose base moved is voided on accept, with the conflict", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      ok(run(sql, A, "doc.save", { sid: sid(1), baseRev: 0, text: "Mine", spans: [{ from: 0, to: 1, by: "user:usr_a" }] }));
      run(sql, agent(sid(1)), "doc.save", { sid: sid(1), baseRev: 1, text: "Not yours" });
      ok(run(sql, A, "doc.save", { sid: sid(1), baseRev: 1, text: "Mine, edited", spans: [{ from: 0, to: 1, by: "user:usr_a" }] }));
      const [p] = proposals(sql);
      expect(run(sql, A, "proposal.accept", { proposalId: p!.id })).toMatchObject({ ok: false, code: "conflict", rev: 2 });
      expect(proposals(sql)[0]).toMatchObject({ state: "void" });
    });
  });
});

const notes = (sql: Sql) => sql.exec("SELECT session_id, what, result_id, at_seq FROM note ORDER BY created_at, id");

describe("read, pref, result, review", () => {
  it("read.set keeps the max; pref.set is the member's own; agents may do neither", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      ok(run(sql, A, "read.set", { sid: sid(1), seq: 7 }));
      ok(run(sql, A, "read.set", { sid: sid(1), seq: 3 }));
      expect(sql.exec("SELECT member, read_seq, audience FROM read")).toEqual([{ member: "usr_a", read_seq: 7, audience: "member:usr_a" }]);
      ok(run(sql, A, "pref.set", { key: "list.width", value: 320 }));
      expect(sql.exec("SELECT member, key, value FROM pref")).toEqual([{ member: "usr_a", key: "list.width", value: "320" }]);
      expect(run(sql, agent(sid(1)), "read.set", { sid: sid(1), seq: 9 })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, agent(sid(1)), "pref.set", { key: "k", value: 1 })).toMatchObject({ ok: false, code: "not_found" });
    });
  });

  it("result.add upserts on (session, kind, ref) with result.changed; review.save; the agent's own session only", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      const pr = { sid: sid(1), kind: "pr", ref: "https://github.com/o/r/pull/1", title: "Fix login" };
      expect(ok(run(sql, agent(sid(1)), "result.add", { resultId: "res_0000000000000001", ...pr })).value).toEqual({ resultId: "res_0000000000000001" });
      expect(ok(run(sql, agent(sid(1)), "result.add", { resultId: "res_0000000000000002", ...pr, title: "Fix login redirect" })).value).toEqual({ resultId: "res_0000000000000001" });
      expect(sql.exec("SELECT id, title FROM result")).toEqual([{ id: "res_0000000000000001", title: "Fix login redirect" }]);
      expect(occurrences(sql)).toEqual(["thread.ready", "result.changed", "result.changed"]);
      ok(run(sql, agent(sid(1)), "review.save", { resultId: "res_0000000000000001", head: "abc123", parts: [part] }));
      expect(sql.exec("SELECT head, parts FROM review")).toEqual([{ head: "abc123", parts: JSON.stringify([part]) }]);
      expect(run(sql, A, "result.add", { resultId: "res_0000000000000003", ...pr })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, agent(sid(2)), "review.save", { resultId: "res_0000000000000001", head: "x", parts: [part] })).toMatchObject({ ok: false, code: "not_found" });
    });
  });

  it("result.add of a new pull request makes its thread Ready on it (R20); other kinds, an update, or a done thread do not", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1), "usr_a", { summary: { lastSeq: 7 } });
      ok(run(sql, agent(sid(1)), "result.add", { resultId: "res_0000000000000001", sid: sid(1), kind: "preview", ref: "https://x.opencomputer.app", title: "Preview" }));
      expect(notes(sql)).toEqual([]);
      ok(run(sql, agent(sid(1)), "result.add", { resultId: "res_0000000000000002", sid: sid(1), kind: "pr", ref: "https://github.com/o/r/pull/1", title: "Fix login" }));
      const first = [{ session_id: sid(1), what: "Pull request: Fix login", result_id: "res_0000000000000002", at_seq: 7 }];
      expect(notes(sql)).toEqual(first);
      ok(run(sql, agent(sid(1)), "result.add", { resultId: "res_0000000000000003", sid: sid(1), kind: "pr", ref: "https://github.com/o/r/pull/1", title: "Fix login redirect" }));
      expect(notes(sql)).toEqual(first);

      seedThread(sql, sid(2), "usr_a", { summary: { lastSeq: 3 } });
      ok(run(sql, A, "thread.done", { sid: sid(2) }));
      ok(run(sql, agent(sid(2)), "result.add", { resultId: "res_0000000000000004", sid: sid(2), kind: "pr", ref: "https://github.com/o/r/pull/2", title: "Late" }));
      expect(notes(sql)).toEqual(first);
    });
  });

  it("result.add of a device keeps one row per instance, its meta replaced on each update, and does not make the thread Ready", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1), "usr_a", { summary: { lastSeq: 4 } });
      const device = { sid: sid(1), kind: "device", ref: "ios_usea_1", title: "iPhone · Greeter" };
      ok(run(sql, agent(sid(1)), "result.add", { resultId: "res_0000000000000001", ...device, meta: { state: "ready", streamToken: "t" } }));
      ok(run(sql, agent(sid(1)), "result.add", { resultId: "res_0000000000000002", ...device, meta: { state: "ended" } }));
      expect(sql.exec("SELECT id, kind, meta FROM result")).toEqual([{ id: "res_0000000000000001", kind: "device", meta: JSON.stringify({ state: "ended" }) }]);
      expect(notes(sql)).toEqual([]);
    });
  });

  it("review.save takes only a summary that fits its schema, and says what does not", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      ok(run(sql, agent(sid(1)), "result.add", { resultId: "res_0000000000000001", sid: sid(1), kind: "pr", ref: "https://github.com/o/r/pull/1", title: "Fix login" }));
      const save = (head: unknown, parts: unknown) => run(sql, agent(sid(1)), "review.save", { resultId: "res_0000000000000001", head, parts });
      // The shape the live tool sent before: parts as an object.
      expect(save("abc", { Redirect: "why" })).toMatchObject({ ok: false, code: "invalid_request", reason: "parts" });
      expect(save("abc", [])).toMatchObject({ ok: false, code: "invalid_request", reason: "parts" });
      expect(save("abc", [{ title: "Redirect", note: "no claim", files: ["src/login.ts"] }])).toMatchObject({ ok: false, code: "invalid_request", reason: "parts" });
      const bad = save("abc", [{ ...part, excerpts: [{ path: "src/login.ts", start: 0, end: 3 }] }]);
      expect(bad).toMatchObject({ ok: false, code: "invalid_request", reason: "parts" });
      expect(bad).toMatchObject({ message: expect.stringContaining("parts/0/excerpts/0/start") });
      expect(save("", [part])).toMatchObject({ ok: false, code: "invalid_request", reason: "head" });
      expect(sql.exec("SELECT head FROM review")).toEqual([]);
    });
  });
});

const part = {
  title: "Redirect after login",
  claim: "Login returns to the page it was opened from.",
  points: ["The return path is checked against the origin."],
  files: [{ path: "src/login.ts", note: "Reads and checks `next`." }],
  excerpts: [{ path: "src/login.ts", start: 12, end: 20, why: "The check." }],
  eye: [{ text: "An open redirect if the check is wrong.", path: "src/login.ts", line: 14 }],
};

describe("proposals", () => {
  const pid = (n: number) => `prp_${String(n).padStart(16, "0")}`;

  it("proposal.create voids an older open one of the same kind and target, and writes proposal.created", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      ok(run(sql, agent(sid(1)), "proposal.create", { proposalId: pid(1), kind: "done", target: sid(1), what: "PR merged" }));
      ok(run(sql, agent(sid(1)), "proposal.create", { proposalId: pid(2), kind: "done", target: sid(1), what: "PR merged, tests pass" }));
      expect(proposals(sql).map((p) => p.state)).toEqual(["void", "open"]);
      expect(occurrences(sql)).toEqual(["proposal.created", "proposal.created"]);
      expect(run(sql, A, "proposal.create", { proposalId: pid(3), kind: "done", target: sid(1), what: "x" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, agent(sid(2)), "proposal.create", { proposalId: pid(3), kind: "done", target: sid(1), what: "x" })).toMatchObject({ ok: false, code: "not_found" });
    });
  });

  it("proposal.accept runs the proposed mutation as the person, with its op; only the owner may accept or dismiss", async () => {
    await withOrg((sql) => {
      seedTrack(sql);
      seedThread(sql, sid(2));
      seedThread(sql, sid(3));
      ok(run(sql, agent(sid(2)), "proposal.create", { proposalId: pid(1), kind: "done", target: sid(2), what: "Done" }));
      expect(run(sql, B, "proposal.accept", { proposalId: pid(1) })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, agent(sid(2)), "proposal.accept", { proposalId: pid(1) })).toMatchObject({ ok: false, code: "not_found" });
      ok(run(sql, A, "proposal.accept", { proposalId: pid(1) }));
      expect(row(sql, sid(2))).toMatchObject({ done_by: "user:usr_a" });
      expect(sql.exec("SELECT name, by FROM op WHERE session_id = ?", sid(2))).toEqual([{ name: "thread.done", by: "user:usr_a" }]);
      expect(sql.exec("SELECT state FROM proposal WHERE id = ?", pid(1))).toEqual([{ state: "accepted" }]);
      expect(run(sql, A, "proposal.accept", { proposalId: pid(1) })).toMatchObject({ ok: false, code: "refused", reason: "not_open" });

      // A wrap made a track: refused, saying what to propose instead.
      const wrap = run(sql, agent(sid(3)), "proposal.create", { proposalId: pid(2), kind: "wrap", target: sid(3), what: "Several pieces of work", args: { name: "Login" } });
      expect(wrap).toMatchObject({ ok: false, code: "refused" });
      expect((wrap as { reason: string }).reason).toContain("Tracks are gone");

      // An older client names a track: the proposal is on the thread it became.
      ok(run(sql, agent(sid(1)), "proposal.create", { proposalId: pid(3), kind: "done", target: tid(1), what: "All shipped" }));
      expect(sql.exec("SELECT target FROM proposal WHERE id = ?", pid(3))).toEqual([{ target: sid(1) }]);
      ok(run(sql, A, "proposal.dismiss", { proposalId: pid(3) }));
      expect(sql.exec("SELECT state FROM proposal WHERE id = ?", pid(3))).toEqual([{ state: "dismissed" }]);
    });
  });

  it("a move proposal accepted places the thread, by the parent or by the track an older client names", async () => {
    await withOrg((sql) => {
      seedTrack(sql);
      seedThread(sql, sid(2));
      seedThread(sql, sid(3));
      ok(run(sql, agent(sid(2)), "proposal.create", { proposalId: pid(1), kind: "move", target: sid(2), what: "Belongs in Dock", args: { parent: sid(1) } }));
      ok(run(sql, A, "proposal.accept", { proposalId: pid(1) }));
      expect(row(sql, sid(2))).toMatchObject({ parent_session: sid(1), placed_by: "user:usr_a" });
      ok(run(sql, agent(sid(3)), "proposal.create", { proposalId: pid(2), kind: "move", target: sid(3), what: "Belongs in Dock", args: { trackId: tid(1) } }));
      expect(sql.exec("SELECT args FROM proposal WHERE id = ?", pid(2))).toEqual([{ args: JSON.stringify({ parent: sid(1) }) }]);
      ok(run(sql, A, "proposal.accept", { proposalId: pid(2) }));
      expect(parentOf(sql, sid(3))).toBe(sid(1));
      // Out again, to the top level.
      ok(run(sql, agent(sid(3)), "proposal.create", { proposalId: pid(3), kind: "move", target: sid(3), what: "Stands alone", args: { parent: null } }));
      ok(run(sql, A, "proposal.accept", { proposalId: pid(3) }));
      expect(parentOf(sql, sid(3))).toBeNull();
      // One check of the id, the routes' own: an id the accept route would refuse is never stored.
      for (const bad of ["prp_abc1", "prp_ABCDEFGHJKMNPQRS", "prp_000000000000000000", "prp_000000000000000u"])
        expect(run(sql, agent(sid(3)), "proposal.create", { proposalId: bad, kind: "done", target: sid(3), what: "x" })).toMatchObject({ ok: false, code: "invalid_request", reason: "proposalId" });
      expect(run(sql, agent(sid(3)), "proposal.create", { proposalId: pid(4), kind: "move", target: sid(3), what: "x", args: {} })).toMatchObject({ ok: false, code: "invalid_request" });
    });
  });
});

describe("undo (19.3)", () => {
  // Each mutation with an inverse, from sid(1) (once a track) with sid(3) under it, and sid(2) on its own.
  const cases: [string, Record<string, unknown>][] = [
    ["thread.rename", { sid: sid(2), title: "Login" }],
    ["thread.place", { sid: sid(2), parent: sid(1) }],
    ["thread.place", { sid: sid(2), trackId: tid(1) }],
    ["thread.place", { sid: sid(3), parent: null }],
    ["thread.done", { sid: sid(1) }],
    ["thread.keep", { sid: sid(2), keep: true }],
    ["thread.writers", { sid: sid(2), writers: ["user:usr_a"] }],
    ["track.rename", { tid: tid(1), name: "Harbor" }],
    ["track.done", { tid: tid(1), outcome: "shipped" }],
    ["track.keep", { tid: tid(1), keep: true }],
  ];
  for (const [name, args] of cases) {
    it(`${name} ${JSON.stringify(args)} is undone back to the rows before it`, async () => {
      await withOrg((sql) => {
        seedTrack(sql);
        seedThread(sql, sid(2));
        seedThread(sql, sid(3), "usr_a", { parent: sid(1) });
        const before = tree(sql);
        const op = opOf(run(sql, A, name, args));
        expect(tree(sql)).not.toEqual(before);
        expect(run(sql, B, "undo", { opId: op })).toMatchObject({ ok: false, code: "not_found" });
        expect(run(sql, agent(sid(1)), "undo", { opId: op })).toMatchObject({ ok: false, code: "not_found" });
        ok(run(sql, A, "undo", { opId: op }));
        expect(tree(sql)).toEqual(name.endsWith(".done") ? broughtBack(before, [sid(1), sid(3)]) : before);
        expect(sql.exec("SELECT undone_by FROM op WHERE id = ?", op)).toEqual([{ undone_by: "user:usr_a" }]);
        expect(run(sql, A, "undo", { opId: op })).toMatchObject({ ok: false, code: "refused", reason: "undone" });
      });
    });
  }

  it("thread.reopen is undone", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      ok(run(sql, A, "thread.done", { sid: sid(1) }));
      const before = tree(sql);
      ok(run(sql, A, "undo", { opId: opOf(run(sql, A, "thread.reopen", { sid: sid(1) })) }));
      expect(tree(sql)).toEqual(before);
    });
  });

  it("a field changed since is refused `changed` with what a reversal would do; `force` does it; undo of the undo redoes", async () => {
    await withOrg((sql) => {
      seedTrack(sql);
      const op = opOf(run(sql, A, "track.rename", { tid: tid(1), name: "Harbor" }));
      ok(run(sql, A, "track.rename", { tid: tid(1), name: "Port" }));
      expect(run(sql, A, "undo", { opId: op })).toMatchObject({
        ok: false,
        code: "refused",
        reason: "changed",
        would: expect.arrayContaining([{ row: `session:${sid(1)}`, column: "title", now: "Port", op: "Harbor", back: "Dock" }]),
      });
      const back = opOf(run(sql, A, "undo", { opId: op, resolution: "force" }));
      expect(row(sql, sid(1))).toMatchObject({ title: "Dock" });
      ok(run(sql, A, "undo", { opId: back }));
      expect(row(sql, sid(1))).toMatchObject({ title: "Port" });
      expect(sql.exec("SELECT undone_by FROM op WHERE id = ?", op)).toEqual([{ undone_by: null }]);
    });
  });

  it("a move is undone to the top level when where it was is gone, or is under it by now", async () => {
    await withOrg((sql) => {
      for (const n of [1, 2, 3]) seedThread(sql, sid(n));
      ok(run(sql, A, "thread.place", { sid: sid(2), parent: sid(1) }));
      const out = opOf(run(sql, A, "thread.place", { sid: sid(2), parent: null }));
      ok(run(sql, A, "thread.place", { sid: sid(1), parent: sid(2) }));
      ok(run(sql, A, "undo", { opId: out }));
      expect(parentOf(sql, sid(2))).toBeNull();

      ok(run(sql, A, "thread.place", { sid: sid(3), parent: sid(2) }));
      const away = opOf(run(sql, A, "thread.place", { sid: sid(3), parent: null }));
      ok(run(sql, A, "thread.delete", { sid: sid(2), threads: "keep" }));
      ok(run(sql, A, "undo", { opId: away, resolution: "force" }));
      expect(parentOf(sql, sid(3))).toBeNull();
    });
  });

  it("an op from before threads had parents has no inverse over today's rows (work 174 5.1 rule 23)", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      const op = opOf(run(sql, A, "thread.keep", { sid: sid(1), keep: true }));
      sql.exec("UPDATE meta SET things = (SELECT version FROM op WHERE id = ?)", op);
      expect(run(sql, A, "undo", { opId: op })).toMatchObject({ ok: false, code: "refused", reason: "no_inverse" });
      expect(row(sql, sid(1))).toMatchObject({ keep: 1 });
    });
  });
});

describe("bots (design 028 5.7, 7)", () => {
  const BOT = sid(1);
  const setBot = (sql: Sql, id = BOT, bot = true, p: Principal = A) => run(sql, p, "thread.bot", { sid: id, bot });
  const refused = (reason: string) => ({ ok: false, code: "refused", reason });

  it("its owner, its own agent and the agent that started it make one; nobody else, and only at the top level", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      seedThread(sql, sid(2));
      seedThread(sql, sid(3), "usr_a", { parent: sid(1) });
      sql.exec("UPDATE session SET created_by = ? WHERE id = ?", `agent:${sid(1)}`, sid(2));
      expect(setBot(sql, sid(2), true, B)).toMatchObject({ ok: false, code: "not_found" });
      expect(setBot(sql, sid(1), true, agent(sid(2)))).toMatchObject({ ok: false, code: "not_found" });
      ok(setBot(sql, sid(2), true, agent(sid(1))));
      ok(setBot(sql, sid(1), true, agent(sid(1))));
      expect(setBot(sql, sid(3))).toMatchObject(refused("not_top"));
      expect([sid(1), sid(2), sid(3)].map((s) => row(sql, s)!.bot)).toEqual([1, 1, 0]);
    });
  });

  it("is as a person last said, either way, and by Undo: no agent changes that", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      const own = (bot: boolean) => setBot(sql, BOT, bot, agent(BOT));
      // What an agent set, an agent changes.
      ok(own(true));
      ok(own(false));
      const made = opOf(own(true));
      ok(run(sql, A, "undo", { opId: made }));
      expect(own(true)).toMatchObject(refused("user_set"));
      ok(setBot(sql));
      expect(own(false)).toMatchObject(refused("user_set"));
      ok(own(true)); // already so
      ok(setBot(sql, BOT, false));
      expect(own(true)).toMatchObject(refused("user_set"));
    });
  });

  it("is never under a thread, by any way there, undo included", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(1));
      seedThread(sql, sid(2));
      const made = opOf(setBot(sql));
      expect(run(sql, A, "thread.place", { sid: BOT, parent: sid(2) })).toMatchObject(refused("not_top"));
      ok(setBot(sql, BOT, false));
      const unmade = sql.exec<{ id: string }>("SELECT id FROM op ORDER BY version DESC LIMIT 1")[0]!.id;
      const placed = opOf(run(sql, A, "thread.place", { sid: BOT, parent: sid(2) }));
      // To be a bot again it would have to be at the top level first.
      expect(run(sql, A, "undo", { opId: unmade })).toMatchObject({ ok: false, code: "refused" });
      expect(row(sql, BOT)).toMatchObject({ bot: 0, parent_session: sid(2) });
      ok(run(sql, A, "undo", { opId: placed }));
      ok(run(sql, A, "undo", { opId: unmade }));
      expect(row(sql, BOT)).toMatchObject({ bot: 1, parent_session: null });
      ok(run(sql, A, "undo", { opId: made }));
      expect(row(sql, BOT)).toMatchObject({ bot: 0 });
    });
  });

  it("does not say it is finished, and what it had said lapses; its person ends it", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      const finish = (n: number) => run(sql, agent(BOT), "proposal.create", { proposalId: `prp_${String(n).padStart(16, "0")}`, kind: "done", target: BOT, what: "Finished" });
      ok(finish(1));
      ok(setBot(sql));
      expect(sql.exec("SELECT state FROM proposal")).toEqual([{ state: "void" }]);
      expect(finish(2)).toMatchObject(refused("is_bot"));
      expect(run(sql, agent(BOT), "thread.done", { sid: BOT, outcome: "x" })).toMatchObject({ ok: false, code: "not_found" });
      ok(run(sql, A, "thread.done", { sid: BOT }));
    });
  });

  it("ends a thread beneath it, with an outcome, once nothing there waits or works, a bot or not", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      seedThread(sql, sid(2), "usr_a", { parent: BOT });
      seedThread(sql, sid(3), "usr_a", { parent: sid(2) });
      seedThread(sql, sid(4), "usr_a", { parent: BOT });
      const done = (id: string, outcome: string | undefined = "Shipped") => run(sql, agent(BOT), "thread.done", { sid: id, ...(outcome ? { outcome } : {}) });
      ok(run(sql, A, "undo", { opId: opOf(done(sid(3))) })); // at any depth, and not a bot
      sql.exec("UPDATE session SET brought_back_at = NULL");
      ok(setBot(sql));
      expect(run(sql, agent(BOT), "thread.done", { sid: sid(2) })).toMatchObject({ ok: false, code: "invalid_request" });
      ok(run(sql, agent(sid(3)), "thread.attention", { sid: sid(3), what: "Which branch?" }));
      expect(done(sid(2))).toMatchObject(refused("waits_on_them"));
      sql.exec("UPDATE need SET state = 'answered'");
      sql.exec("UPDATE session SET summary = ?, blocked = 0 WHERE id = ?", JSON.stringify({ ...emptySummary({}, "x"), status: "running" }), sid(3));
      expect(done(sid(2))).toMatchObject(refused("working"));
      sql.exec("UPDATE session SET summary = ? WHERE id = ?", JSON.stringify(emptySummary({}, "x")), sid(3));
      const op = opOf(done(sid(2)));
      expect(row(sql, sid(2))).toMatchObject({ outcome: "Shipped", done_by: `agent:${BOT}` });
      ok(run(sql, A, "undo", { opId: op }));
      expect(row(sql, sid(2))).toMatchObject({ done_at: null });
      // One a person put there is the person's to end.
      seedThread(sql, sid(5));
      ok(run(sql, A, "thread.place", { sid: sid(5), parent: BOT }));
      expect(done(sid(5))).toMatchObject(refused("user_set"));
      ok(run(sql, A, "thread.place", { sid: sid(4), parent: null }));
      ok(run(sql, A, "thread.place", { sid: sid(4), parent: BOT }));
      expect(done(sid(4))).toMatchObject(refused("user_set"));
    });
  });

  it("is not ended from below, from beside, by a conversation of its bot, or with another person's thread under it", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      seedThread(sql, sid(2), "usr_a", { parent: BOT });
      seedThread(sql, sid(3), "usr_a", { parent: BOT });
      const done = (by: string, id: string) => run(sql, agent(by), "thread.done", { sid: id, outcome: "Shipped" });
      for (const [by, id] of [[sid(2), BOT], [sid(2), sid(3)], [sid(2), sid(2)]] as const) expect(done(by, id)).toMatchObject({ ok: false, code: "not_found" });
      ok(setBot(sql));
      const talk = sql.exec<{ id: string }>("SELECT id FROM session WHERE parent_session = ? AND conversation_key IS NOT NULL", BOT)[0]!.id;
      expect(done(talk, sid(2))).toMatchObject({ ok: false, code: "not_found" });
      expect(done(BOT, talk)).toMatchObject(refused("is_conversation"));
      seedThread(sql, sid(4), "usr_b", { parent: sid(2) });
      expect(done(BOT, sid(2))).toMatchObject(refused("user_set"));
      ok(done(BOT, sid(3)));
    });
  });

  it("offered Done by the thread above, keeps what it said itself when it finished", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      seedThread(sql, sid(2), "usr_a", { parent: BOT });
      const offer = (by: string, n: number, what: string) => ok(run(sql, agent(by), "proposal.create", { proposalId: `prp_${String(n).padStart(16, "0")}`, kind: "done", target: sid(2), what }));
      const open = () => sql.exec("SELECT by, what FROM proposal WHERE state = 'open'");
      offer(BOT, 1, "No longer needed");
      expect(open()).toEqual([{ by: `agent:${BOT}`, what: "No longer needed" }]);
      offer(sid(2), 2, "Shipped");
      offer(BOT, 3, "No longer needed");
      expect(open()).toEqual([{ by: `agent:${sid(2)}`, what: "Shipped" }]);
    });
  });

  it("leaves open what a person started, put or opened again under the thread it ends, and what has a schedule", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      ok(setBot(sql));
      const child = sid(2);
      const under = sid(3);
      seedThread(sql, child, "usr_a", { parent: BOT });
      seedThread(sql, under, "usr_a", { parent: child });
      const done = () => run(sql, agent(BOT), "thread.done", { sid: child, outcome: "Shipped" });
      const cases: [string, string, () => void][] = [
        ["user_set", "a person started it", () => sql.exec("UPDATE session SET created_by = 'user:usr_a' WHERE id = ?", under)],
        ["user_set", "a person put it there", () => sql.exec("UPDATE session SET placed_by = 'user:usr_a' WHERE id = ?", under)],
        ["user_set", "a person opened it again", () => sql.exec("UPDATE session SET brought_back_at = 1 WHERE id = ?", under)],
        ["scheduled", "it has a schedule", () => ok(run(sql, A, "schedule.set", { sid: under, when: { type: "cron", cron: "0 * * * *", timezone: "UTC" }, input: "Check", action: { type: "turn" } }))],
      ];
      for (const [reason, why, make] of cases) {
        make();
        expect(done(), why).toMatchObject(refused(reason));
        expect(row(sql, child)!.done_at, why).toBeNull();
        // Ended by its person, it is in nobody's way.
        ok(run(sql, A, "thread.done", { sid: under }));
        ok(done());
        sql.exec("UPDATE session SET done_at = NULL, done_by = NULL, brought_back_at = NULL, created_by = ?, placed_by = ? WHERE id = ?", `agent:${child}`, `agent:${child}`, under);
        sql.exec("UPDATE session SET done_at = NULL, done_by = NULL WHERE id = ?", child);
      }
    });
  });

  it("does not end again what a person opened again, by Reopen or by Undo", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      ok(setBot(sql));
      seedThread(sql, sid(2), "usr_a", { parent: BOT });
      const done = () => run(sql, agent(BOT), "thread.done", { sid: sid(2), outcome: "Shipped" });
      const op = opOf(done());
      const back = opOf(run(sql, A, "undo", { opId: op }));
      expect(done()).toMatchObject(refused("user_set"));
      // The person takes their Undo back: it is Done as it was, and theirs to open.
      ok(run(sql, A, "undo", { opId: back }));
      expect(row(sql, sid(2))).toMatchObject({ outcome: "Shipped", brought_back_at: null });
      ok(run(sql, A, "thread.reopen", { sid: sid(2) }));
      expect(done()).toMatchObject(refused("user_set"));
    });
  });

  it("does not end one a person ended and took back, and PATCH says which field it is", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      ok(setBot(sql));
      seedThread(sql, sid(2), "usr_a", { parent: BOT });
      const op = opOf(run(sql, A, "thread.done", { sid: sid(2) }));
      ok(run(sql, A, "undo", { opId: op }));
      expect(run(sql, agent(BOT), "thread.done", { sid: sid(2), outcome: "Shipped" })).toMatchObject(refused("user_set"));
      expect(patchSession(sql, Date.now(), agent(BOT), sid(2), { archived: true })).toMatchObject({ ok: false, code: "invalid_request", status: 400, field: "archived" });
    });
  });

  it("ends several at once as one op, each answered on its own, and one Undo takes back them all", async () => {
    await withOrg((sql) => {
      for (const [n, parent] of [[1, 0], [2, 1], [3, 2], [4, 1], [5, 1]] as const) seedThread(sql, sid(n), "usr_a", parent ? { parent: sid(parent) } : {});
      ok(run(sql, agent(sid(4)), "thread.attention", { sid: sid(4), what: "Which branch?" }));
      const end = (by: Principal, ...n: number[]) => run(sql, by, "work.done", { items: n.map((x) => ({ sid: sid(x), outcome: `Out ${x}` })) });
      const out = ok(end(agent(BOT), 2, 4, 3, 5, 1, 9)) as unknown as { value: { op: string; items: unknown[] } };
      expect(out.value.items).toEqual([
        { sid: sid(2), result: "done" },
        { sid: sid(4), result: "refused", reason: "waits_on_them" },
        { sid: sid(3), result: "done" },
        { sid: sid(5), result: "done" },
        { sid: sid(1), result: "refused", reason: "not_found" },
        { sid: sid(9), result: "refused", reason: "not_found" },
      ]);
      // Named with the thread above it, one keeps its own outcome.
      expect([2, 3, 5].map((n) => row(sql, sid(n))!.outcome)).toEqual(["Out 2", "Out 3", "Out 5"]);
      expect((ok(end(agent(BOT), 2)) as { value?: unknown }).value).toEqual({ op: null, items: [{ sid: sid(2), result: "already" }] });
      expect(run(sql, B, "undo", { opId: out.value.op })).toMatchObject({ ok: false, code: "not_found" });
      ok(run(sql, A, "undo", { opId: out.value.op }));
      expect([2, 3, 5].map((n) => row(sql, sid(n))!.done_at)).toEqual([null, null, null]);
      expect(end(A, 2)).toMatchObject({ ok: false, code: "not_found" });
      expect(end(agent(BOT))).toMatchObject({ ok: false, code: "invalid_request" });
    });
  });

  it("opens again only what it ended itself, with the threads above it, and may end that again", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      seedThread(sql, sid(2), "usr_a", { parent: BOT });
      seedThread(sql, sid(3), "usr_a", { parent: sid(2) });
      const done = (by: Principal, n: number) => ok(run(sql, by, "thread.done", { sid: sid(n), outcome: "Shipped" }));
      const reopen = (by: string, n: number) => run(sql, agent(by), "thread.reopen", { sid: sid(n) });
      done(agent(BOT), 2);
      expect(reopen(sid(3), 2)).toMatchObject({ ok: false, code: "not_found" });
      expect(reopen(sid(2), 2)).toMatchObject({ ok: false, code: "not_found" });
      ok(reopen(BOT, 3));
      for (const n of [2, 3]) expect(row(sql, sid(n))).toMatchObject({ done_at: null, brought_back_at: null });
      done(agent(BOT), 3);
      done(A, 2);
      // The one above is the person's Done, and would open too.
      expect(reopen(BOT, 3)).toMatchObject(refused("user_set"));
      expect(reopen(BOT, 2)).toMatchObject(refused("user_set"));
      expect(row(sql, sid(3))!.done_at).not.toBeNull();
    });
  });

  it("its Doc is not written by the agents under it", async () => {
    await withOrg((sql) => {
      seedThread(sql, BOT);
      seedThread(sql, sid(2), "usr_a", { parent: BOT });
      // One beneath saves by its own name; the Doc is its top-level thread's.
      const save = (p: Principal, baseRev: number, text: string) => run(sql, p, "doc.save", { sid: p.session ?? BOT, baseRev, text, spans: [] });
      ok(save(agent(sid(2)), 0, "One"));
      ok(setBot(sql));
      expect(save(agent(sid(2)), 1, "Two")).toMatchObject(refused("doc_read_only"));
      ok(save(agent(BOT), 1, "Three"));
      ok(save(A, 2, "Four"));
    });
  });
});
