import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { type Principal } from "../src/auth/principal.js";
import type { FeedFrame, FeedPush } from "../src/actors/org/contract.js";
import { feed, mutate, publishFrame } from "../src/actors/org/feed.js";
import { runMutation, type MutationOutcome } from "../src/actors/org/mutations/run.js";
import { addNeed, addNote } from "../src/actors/org/needs.js";
import { STEPS } from "../src/actors/org/schema.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { doc, search, thread, threads } from "../src/actors/org/work.js";
import { appSurfaceNow } from "../src/ids/surface-ids.js";

/**
 * What a client from before threads had parents reads and writes after the copy (work 174 section 4,
 * section 6 risk 1): tracks and places, projected from threads. Goes with legacy-projection.ts.
 */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`legacy-${seq}-${Math.random()}`), async (_instance, state) => {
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
const member = (subject: string): Principal => ({
  ...base,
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

function seedThread(sql: Sql, id: string, parent?: string): void {
  transact(sql, Date.now(), (tx) => {
    tx.addSession({
      id,
      owner: "usr_a",
      origin: { type: "api", client: null, slack: null },
      machine: "org_t",
      parentSession: parent ?? null,
      createdBy: parent ? `agent:${parent}` : "user:usr_a",
      summary: emptySummary({}, "First words"),
    });
  });
}

const run = (sql: Sql, p: Principal, name: string, args: Record<string, unknown>): MutationOutcome => transact(sql, Date.now(), (tx) => runMutation(tx, p, name, args));
const ok = (out: MutationOutcome) => {
  expect(out).toMatchObject({ ok: true });
  return out as { ok: true; value?: { op?: string; trackId?: string } };
};
const row = (sql: Sql, id: string) => sql.exec<Record<string, unknown>>("SELECT * FROM session WHERE id = ?", id)[0];

type R = { kind: string; id: string; [k: string]: unknown };
const old = (sql: Sql, q: { after?: string; kinds?: string[] } = {}) => feed(sql, Date.now(), A, { ...q, legacy: true }) as FeedFrame & { rows: R[] };
const of = (rows: R[], kind: string) => Object.fromEntries(rows.filter((r) => r.kind === kind).map((r) => [r.id, r]));
const push = (sql: Sql) => {
  const to = sql.exec<{ version: number }>("SELECT version FROM meta WHERE k = 1")[0]!.version;
  return publishFrame(sql, { from: to - 1, to }, true) as FeedPush;
};

/**
 * 1: the track `tid(1)` of before the copy, with 2 under it. 3: a thread on its own. 4: a thread made
 * after the copy, with 5 under it.
 */
function seed(sql: Sql): void {
  seedThread(sql, sid(1));
  sql.exec("UPDATE session SET was_track = ?, title = 'Dock', title_by = 'user:usr_a' WHERE id = ?", tid(1), sid(1));
  seedThread(sql, sid(2), sid(1));
  seedThread(sql, sid(3));
  seedThread(sql, sid(4));
  seedThread(sql, sid(5), sid(4));
}

describe("the feed of a client that does not announce `things`", () => {
  it("a snapshot is tracks and places: every thing a track, every thread placed, no need or note rows", async () => {
    await withOrg((sql) => {
      seed(sql);
      transact(sql, Date.now(), (tx) => {
        addNeed(tx, { sessionId: sid(2), what: "Which port?", options: null, recommend: null, holds: null, audience: "org" });
        addNeed(tx, { sessionId: sid(2), what: "Ship on Friday?", options: null, recommend: null, holds: null, audience: "org" });
        addNote(tx, { sessionId: sid(3), what: "The draft is up", resultId: null, audience: "org" });
        tx.sql.exec("INSERT INTO doc (track_id, session_id, rev, text, spans, version, audience) VALUES (?, ?, 1, 'Goal', '[]', ?, 'org')", tid(1), sid(1), tx.version());
      });
      const frame = old(sql);
      expect(new Set(frame.rows.map((r) => r.kind))).toEqual(new Set(["session", "place", "track", "doc"]));

      const tracks = of(frame.rows, "track");
      const made = `trk_${sid(4).slice(3)}`;
      expect(Object.keys(tracks).sort()).toEqual([tid(1), made].sort());
      expect(tracks[tid(1)]).toMatchObject({ owner: "usr_a", name: "Dock", nameBy: "user:usr_a", agentSession: sid(1), stand: null, standAt: null, doneAt: null, keep: false });
      // A thing made after the copy: a track by an id of its own, stored, so what the client sends back resolves.
      expect(tracks[made]).toMatchObject({ agentSession: sid(4), name: "First words" });
      expect(row(sql, sid(4))).toMatchObject({ was_track: made });

      const sessions = of(frame.rows, "session");
      expect([sid(1), sid(2), sid(3), sid(4), sid(5)].map((id) => sessions[id]!.role)).toEqual(["track", null, null, "track", null]);

      const places = of(frame.rows, "place");
      expect(Object.keys(places)).toHaveLength(5);
      expect([sid(1), sid(2), sid(3), sid(4), sid(5)].map((id) => places[id]!.trackId)).toEqual([null, tid(1), null, null, made]);
      expect(places[sid(2)]).toMatchObject({ sessionId: sid(2), parentSession: sid(1), attention: "Ship on Friday?", readySeq: null, doneAt: null, earlierAt: null, keep: false, placedBy: `agent:${sid(1)}` });
      expect(places[sid(3)]).toMatchObject({ attention: null, readyWhat: "The draft is up", readyResult: null });
      expect(typeof places[sid(3)]!.readySeq).toBe("number");

      // The Doc is the track's, by the track's id.
      expect(of(frame.rows, "doc")).toMatchObject({ [tid(1)]: { trackId: tid(1), sessionId: sid(1), text: "Goal" } });
      expect(frame.counts).toEqual({ earlier: 0, trackEarlier: {} });

      // A client that announces `things` reads none of it.
      const now = feed(sql, Date.now(), A, {}) as FeedFrame & { rows: R[] };
      expect(new Set(now.rows.map((r) => r.kind))).toEqual(new Set(["session", "need", "note", "doc"]));
      expect(now.rows.some((r) => r.role === "track")).toBe(false);

      // `kinds` are the kinds of the old shape.
      expect(new Set(old(sql, { kinds: ["place"] }).rows.map((r) => r.kind))).toEqual(new Set(["place"]));
      expect(old(sql, { kinds: ["pref", "machine"] }).rows).toEqual([]);
    });
  });

  it("a Done track stays in the snapshot; its Done threads are counted under it, and Earlier leaves the track out", async () => {
    await withOrg((sql) => {
      seed(sql);
      ok(run(sql, A, "track.done", { tid: tid(1), outcome: "shipped" }));
      ok(run(sql, A, "thread.done", { sid: sid(3) }));
      expect(row(sql, sid(1))!.earlier_at).not.toBeNull();
      const frame = old(sql);
      expect(of(frame.rows, "track")[tid(1)]).toMatchObject({ outcome: "shipped" });
      expect(of(frame.rows, "track")[tid(1)]!.doneAt).toEqual(expect.any(String));
      expect(of(frame.rows, "session")[sid(1)]).toMatchObject({ role: "track" });
      expect(of(frame.rows, "session")[sid(2)]).toBeUndefined();
      expect(frame.counts).toEqual({ earlier: 2, trackEarlier: { [tid(1)]: 1 } });

      // The pages it reads then: Earlier's threads without the track, and the track's own.
      const earlier = threads(sql, A, { earlier: true, legacy: true }).rows as R[];
      expect(Object.keys(of(earlier, "place")).sort()).toEqual([sid(1), sid(2), sid(3)]);
      expect(of(earlier, "place")[sid(2)]).toMatchObject({ trackId: tid(1), doneAt: expect.any(String), earlierAt: expect.any(String) });
      const under = threads(sql, A, { earlier: true, trackId: tid(1), legacy: true }).rows as R[];
      expect(Object.keys(of(under, "place"))).toEqual([sid(2)]);
    });
  });

  it("a delta carries the place a need, a note or a move changed, and a track that is no more", async () => {
    await withOrg((sql) => {
      seed(sql);
      let at = old(sql).to;
      const delta = () => {
        const f = old(sql, { after: at });
        at = f.to;
        return f;
      };

      transact(sql, Date.now(), (tx) => addNeed(tx, { sessionId: sid(3), what: "Pick one", options: null, recommend: null, holds: null, audience: "org" }));
      let f = delta();
      expect(f.rows.filter((r) => r.kind === "place")).toMatchObject([{ id: sid(3), attention: "Pick one" }]);
      expect(f.rows.some((r) => r.kind === "need")).toBe(false);
      // What Live sends a socket that did not announce `things` is the same range, so projected.
      expect(push(sql).legacy!.rows.filter((r) => r.kind === "place")).toMatchObject([{ id: sid(3), attention: "Pick one", audience: "org" }]);
      expect(push(sql).rows.some((r) => r.kind === "place" || r.kind === "track")).toBe(false);

      // A thread moved into a track, by the track's id.
      ok(run(sql, A, "thread.place", { sid: sid(3), trackId: tid(1) }));
      f = delta();
      expect(of(f.rows, "place")[sid(3)]).toMatchObject({ trackId: tid(1), parentSession: sid(1) });

      // A track moved under another thread is a track no more. It is in the track above; the thread
      // under it is not directly in that track, so it lists loose, as a thread started by a thread
      // of a track listed before, with its parent named.
      ok(run(sql, A, "thread.place", { sid: sid(4), parent: sid(1) }));
      f = delta();
      const made = `trk_${sid(4).slice(3)}`;
      expect(f.gone).toContainEqual({ kind: "track", id: made });
      expect(of(f.rows, "place")[sid(4)]).toMatchObject({ trackId: tid(1), parentSession: sid(1) });
      expect(of(f.rows, "place")[sid(5)]).toMatchObject({ trackId: null, parentSession: sid(4) });
      expect(of(f.rows, "session")[sid(4)]).toMatchObject({ role: null });
      expect(push(sql).legacy!.gone).toContainEqual({ kind: "track", id: made, audience: "org" });
      expect(push(sql).gone.some((g) => g.kind === "track")).toBe(false);

      // A deleted thread takes its place with it.
      ok(run(sql, A, "thread.delete", { sid: sid(3) }));
      f = delta();
      expect(f.gone).toEqual(expect.arrayContaining([{ kind: "session", id: sid(3) }, { kind: "place", id: sid(3) }]));
    });
  });

  it("a proposal and an op are the track's; a move names the track it goes to", async () => {
    await withOrg((sql) => {
      seed(sql);
      ok(run(sql, agent(sid(1)), "proposal.create", { proposalId: "prp_0000000000000001", kind: "done", what: "It shipped", target: sid(1), args: { outcome: "shipped" } }));
      ok(run(sql, agent(sid(3)), "proposal.create", { proposalId: "prp_0000000000000002", kind: "move", what: "It belongs with Dock", target: sid(3), args: { parent: sid(1) } }));
      ok(run(sql, A, "track.rename", { tid: tid(1), name: "Harbor" }));
      const frame = old(sql);
      const proposals = of(frame.rows, "proposal");
      expect(proposals["prp_0000000000000001"]).toMatchObject({ target: tid(1) });
      expect(proposals["prp_0000000000000002"]).toMatchObject({ target: sid(3), args: { trackId: tid(1), parent: sid(1) } });
      expect(Object.values(of(frame.rows, "op"))).toMatchObject([{ name: "thread.rename", sessionId: sid(1), trackId: tid(1) }]);
    });
  });

  it("a track lists the threads directly under its thread, and those the copy found in it; a deeper one is loose", async () => {
    await withOrg((sql) => {
      seed(sql);
      // 6 under 2: in track 1 before the copy (its `place` of then says so). 7 under 2: started after, by a thread of the track.
      seedThread(sql, sid(6), sid(2));
      seedThread(sql, sid(7), sid(2));
      sql.exec("INSERT INTO place (session_id, track_id, position, placed_by, parent_session, version, audience) VALUES (?, ?, 1, 'user:usr_a', ?, 1, 'org')", sid(6), tid(1), sid(2));
      const places = () => of(old(sql).rows, "place");
      expect([sid(2), sid(6), sid(7)].map((id) => places()[id]!.trackId)).toEqual([tid(1), tid(1), null]);
      expect(places()[sid(7)]).toMatchObject({ parentSession: sid(2), doneAt: null });

      // The track's page and its Done count are the same threads.
      for (const id of [sid(2), sid(6), sid(7)]) ok(run(sql, A, "thread.done", { sid: id }));
      sql.exec("UPDATE session SET earlier_at = done_at WHERE done_at IS NOT NULL");
      const under = threads(sql, A, { earlier: true, trackId: tid(1), legacy: true }).rows as R[];
      expect(Object.keys(of(under, "place")).sort()).toEqual([sid(2), sid(6)]);
      expect(old(sql).counts).toEqual({ earlier: 3, trackEarlier: { [tid(1)]: 2 } });
      const loose = threads(sql, A, { earlier: true, legacy: true }).rows as R[];
      expect(of(loose, "place")[sid(7)]).toMatchObject({ trackId: null });

      // Out of the track's thread, the `place` of before says nothing: moved to another track's thread, it is that track's.
      ok(run(sql, A, "thread.place", { sid: sid(6), trackId: null }));
      const place6 = () => (thread(sql, A, sid(6), true)!.rows as R[])[1];
      expect(place6()).toMatchObject({ trackId: null, parentSession: null });
      ok(run(sql, A, "thread.place", { sid: sid(6), parent: sid(5) }));
      expect(place6()).toMatchObject({ trackId: null, parentSession: sid(5) });
      ok(run(sql, A, "thread.place", { sid: sid(6), parent: sid(4) }));
      expect(place6()).toMatchObject({ trackId: `trk_${sid(4).slice(3)}`, parentSession: sid(4) });
    });
  });

  it("a move proposed by a runner of before, by the track's id, is taken, shown and accepted", async () => {
    await withOrg((sql) => {
      seed(sql);
      // What the runner of the build before sends: `args.trackId`, no `parent`.
      ok(run(sql, agent(sid(3)), "proposal.create", { proposalId: "prp_0000000000000003", kind: "move", what: "It belongs with Dock", target: sid(3), args: { trackId: tid(1) } }));
      expect(of(old(sql).rows, "proposal")["prp_0000000000000003"]).toMatchObject({ type: "move", target: sid(3), state: "open", args: { trackId: tid(1) } });
      // A track that is not there, as before.
      expect(run(sql, agent(sid(3)), "proposal.create", { proposalId: "prp_0000000000000004", kind: "move", what: "x", target: sid(3), args: { trackId: tid(9) } })).toMatchObject({ ok: false });
      const at = old(sql).to;
      ok(run(sql, A, "proposal.accept", { proposalId: "prp_0000000000000003" }));
      expect(row(sql, sid(3))).toMatchObject({ parent_session: sid(1) });
      const f = old(sql, { after: at });
      expect(of(f.rows, "place")[sid(3)]).toMatchObject({ trackId: tid(1) });
      // Its op reads as the move into a track it was before: the old transcript's "joined" line.
      const ops = Object.values(of(f.rows, "op")) as R[];
      expect(ops.filter((o) => o.name === "thread.place")).toMatchObject([{ sessionId: sid(3), trackId: tid(1), args: { sid: sid(3), trackId: tid(1) } }]);
    });
  });

  it("the Undo of a client from before: its own inverse mutations, and `undo` by the op's id", async () => {
    await withOrg((sql) => {
      seed(sql);
      // A move, then the toast's Undo: the same mutation with the track it came from.
      const moved = ok(run(sql, A, "thread.place", { sid: sid(2), trackId: null }));
      let ops = of(old(sql).rows, "op");
      // Taken out: the op names no track to go to, and is still the op of the track it left.
      expect(ops[moved.value!.op!]).toMatchObject({ name: "thread.place", trackId: tid(1), args: { sid: sid(2), trackId: null } });
      ok(run(sql, A, "thread.place", { sid: sid(2), trackId: tid(1) }));
      expect(of(old(sql).rows, "place")[sid(2)]).toMatchObject({ trackId: tid(1) });

      // Done and its Undo (`thread.reopen`); a track's (`track.reopen`); a dissolve's (`track.create` is not it: `undo`).
      ok(run(sql, A, "thread.done", { sid: sid(2) }));
      ok(run(sql, A, "thread.reopen", { sid: sid(2) }));
      expect(of(old(sql).rows, "place")[sid(2)]).toMatchObject({ doneAt: null });
      ok(run(sql, A, "track.done", { tid: tid(1) }));
      ok(run(sql, A, "track.reopen", { tid: tid(1) }));
      expect(of(old(sql).rows, "track")[tid(1)]).toMatchObject({ doneAt: null });

      // The transcript line's Undo of an agent's move: `undo { opId }`.
      seedThread(sql, sid(6), sid(1));
      const by = ok(run(sql, agent(sid(6)), "thread.place", { sid: sid(6), trackId: null }));
      ops = of(old(sql).rows, "op");
      expect(ops[by.value!.op!]).toMatchObject({ by: `agent:${sid(6)}`, sessionId: sid(6), trackId: tid(1), args: { trackId: null } });
      expect(of(old(sql).rows, "place")[sid(6)]).toMatchObject({ trackId: null });
      ok(run(sql, A, "undo", { opId: by.value!.op! }));
      expect(of(old(sql).rows, "place")[sid(6)]).toMatchObject({ trackId: tid(1), parentSession: sid(1) });

      // The reply to a mutation now carries `opId`; a client from before reads `ok` and `version` only.
      const reply = mutate(sql, Date.now(), A, { id: "mut_0000000000000001", name: "thread.done", args: { sid: sid(3) } } as never, "h");
      expect(reply).toMatchObject({ protocol: 1, opId: expect.any(String), version: expect.any(Number) });
      expect("error" in reply).toBe(false);
    });
  });

  it("a track made from a thread: the op is that thread's, as before", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(3));
      const out = ok(run(sql, agent(sid(3)), "track.create", { tid: tid(2), agentSessionId: sid(7), sid: sid(3) }));
      expect(of(old(sql).rows, "op")[out.value!.op!]).toMatchObject({ name: "track.create", sessionId: sid(3), trackId: tid(2), args: { tid: tid(2), sid: sid(3) } });
    });
  });

  it("the reads: a thread, a search and a track's Doc, in the old shape", async () => {
    await withOrg((sql) => {
      seed(sql);
      const one = thread(sql, A, sid(2), true)!.rows as R[];
      expect(one.map((r) => r.kind)).toEqual(["session", "place"]);
      expect(one[1]).toMatchObject({ trackId: tid(1) });
      expect((thread(sql, A, sid(2))!.rows as R[]).map((r) => r.kind)).toEqual(["session"]);
      const found = search(sql, A, { q: "dock", legacy: true }).rows as R[];
      expect(found.map((r) => r.kind).sort()).toEqual(["place", "session", "track"]);
      expect(doc(sql, A, tid(1))).toMatchObject({ id: tid(1), trackId: tid(1), sessionId: sid(1) });
      expect(doc(sql, A, sid(1))).toMatchObject({ id: sid(1), sessionId: sid(1) });
    });
  });
});

describe("the track mutations of a client from before (work 174 section 4)", () => {
  it("track.create makes a top-level thread and answers as a track; Undo makes it a plain thread", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(3));
      seedThread(sql, sid(6), sid(3));
      const at = old(sql).to;
      const out = ok(run(sql, A, "track.create", { tid: tid(2), agentSessionId: sid(7), name: " Login ", firstInput: "Plan the login work" }));
      expect(out.value).toMatchObject({ trackId: tid(2), op: expect.any(String) });
      expect(row(sql, sid(7))).toMatchObject({ was_track: tid(2), parent_session: null, owner: "usr_a", title: "Login", title_by: null, writers: '["user:usr_a"]' });
      // Its surfaces are `app` alone, as an agent's thread's (design 022 3.1).
      expect(sql.exec<{ id: string; kind: string }>("SELECT id, kind FROM surface WHERE session_id = ?", sid(7))).toEqual([{ id: appSurfaceNow(sid(7)).id, kind: "app" }]);
      const owed = sql.exec<{ call: string; body: string }>("SELECT call, body FROM _owed ORDER BY n").map((r) => `${r.call} ${r.body}`);
      expect(owed.some((c) => c.startsWith("Computer.start") && c.includes(sid(7)))).toBe(true);
      expect(owed.some((c) => c.includes("Plan the login work") && c.includes("Do not start threads until the person asks you to."))).toBe(true);
      const f = old(sql, { after: at });
      expect(of(f.rows, "track")[tid(2)]).toMatchObject({ name: "Login", nameBy: null, agentSession: sid(7), owner: "usr_a" });
      expect(of(f.rows, "session")[sid(7)]).toMatchObject({ role: "track" });
      expect(of(f.rows, "op")[out.value!.op!]).toMatchObject({ name: "track.create", trackId: tid(2) });

      // The ids are taken; a thread under another cannot be wrapped.
      expect(run(sql, A, "track.create", { tid: tid(2), agentSessionId: sid(8) })).toMatchObject({ ok: false, code: "taken" });
      expect(run(sql, A, "track.create", { tid: tid(3), agentSessionId: sid(7) })).toMatchObject({ ok: false, code: "taken" });
      expect(run(sql, A, "track.create", { tid: tid(3), agentSessionId: sid(8), sid: sid(6) })).toMatchObject({ ok: false, code: "refused", reason: "in_track" });
      expect(run(sql, B, "track.create", { tid: tid(3), agentSessionId: sid(8), sid: sid(3) })).toMatchObject({ ok: false, code: "not_found" });

      // A session started in it by the track's id goes under the thread.
      ok(run(sql, A, "thread.place", { sid: sid(6), trackId: null }));
      ok(run(sql, A, "thread.place", { sid: sid(6), trackId: tid(2) }));
      expect(row(sql, sid(6))).toMatchObject({ parent_session: sid(7) });
      ok(run(sql, A, "thread.place", { sid: sid(6), trackId: null }));

      const before = old(sql).to;
      ok(run(sql, A, "undo", { opId: out.value!.op! }));
      expect(row(sql, sid(7))).toMatchObject({ was_track: null });
      expect(old(sql, { after: before }).gone).toContainEqual({ kind: "track", id: tid(2) });
    });
  });

  it("track.create wraps a thread: it goes under the new one, and Undo takes it out again", async () => {
    await withOrg((sql) => {
      seedThread(sql, sid(3));
      const out = ok(run(sql, A, "track.create", { tid: tid(2), agentSessionId: sid(7), sid: sid(3) }));
      expect(row(sql, sid(3))).toMatchObject({ parent_session: sid(7), placed_by: "user:usr_a" });
      expect(of(old(sql).rows, "place")[sid(3)]).toMatchObject({ trackId: tid(2) });
      ok(run(sql, A, "undo", { opId: out.value!.op! }));
      expect(row(sql, sid(3))).toMatchObject({ parent_session: null });
      expect(row(sql, sid(7))).toMatchObject({ was_track: null });
      expect(Object.keys(of(old(sql).rows, "track"))).toEqual([]);
      // An agent wraps its own thread only, and not after a person undid it.
      expect(run(sql, agent(sid(3)), "track.create", { tid: tid(3), agentSessionId: sid(8), sid: sid(3) })).toMatchObject({ ok: false, code: "refused", reason: "user_set" });
      expect(run(sql, agent(sid(3)), "track.create", { tid: tid(3), agentSessionId: sid(8) })).toMatchObject({ ok: false, code: "not_found" });
    });
  });

  it("track.set_stand writes the stand a client from before shows; a client of now is sent none", async () => {
    await withOrg((sql) => {
      seed(sql);
      const at = old(sql).to;
      expect(run(sql, A, "track.set_stand", { tid: tid(1), stand: "Draft" })).toMatchObject({ ok: true });
      expect(run(sql, agent(sid(1)), "track.set_stand", { tid: tid(1), stand: "Waiting on review" })).toMatchObject({ ok: true });
      expect(run(sql, B, "track.set_stand", { tid: tid(1), stand: "x" })).toMatchObject({ ok: false, code: "not_found" });
      expect(run(sql, A, "track.set_stand", { tid: tid(9), stand: "x" })).toMatchObject({ ok: false, code: "not_found" });
      expect(row(sql, sid(1))).toMatchObject({ stand: "Waiting on review", stand_at: expect.any(Number) });
      // It reaches an open tab as a delta of the track.
      const f = old(sql, { after: at });
      expect(of(f.rows, "track")[tid(1)]).toMatchObject({ stand: "Waiting on review", standAt: expect.any(String) });
      expect(push(sql).legacy!.rows.filter((r) => r.kind === "track")).toMatchObject([{ id: tid(1), stand: "Waiting on review" }]);
      // Design 026 retires the stand: no row of the shape of now carries it.
      const now = feed(sql, Date.now(), A, {}) as FeedFrame & { rows: R[] };
      expect(JSON.stringify(now.rows)).not.toContain("Waiting on review");
      expect(JSON.stringify(push(sql).rows)).not.toContain("Waiting on review");
    });
  });

  it("track.dissolve puts the threads under it at the top level; the thread stays, a track no more; Undo puts them back", async () => {
    await withOrg((sql) => {
      seed(sql);
      sql.exec("UPDATE session SET summary = json_set(summary, '$.status', 'running') WHERE id = ?", sid(2));
      for (const p of [B, agent(sid(1))]) expect(run(sql, p, "track.dissolve", { tid: tid(1), threads: "keep" })).toMatchObject({ ok: false, code: "not_found" });
      const at = old(sql).to;
      const out = ok(run(sql, A, "track.dissolve", { tid: tid(1), threads: "stop" }));
      expect(row(sql, sid(2))).toMatchObject({ parent_session: null });
      expect(row(sql, sid(1))).toMatchObject({ was_track: null, parent_session: null });
      expect(sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'SessionLog.accept'").some((r) => r.body.includes(sid(2)) && r.body.includes('"interrupt"'))).toBe(true);
      const f = old(sql, { after: at });
      expect(f.gone).toContainEqual({ kind: "track", id: tid(1) });
      expect(of(f.rows, "place")[sid(2)]).toMatchObject({ trackId: null });
      expect(of(f.rows, "session")[sid(1)]).toMatchObject({ role: null });
      expect(of(f.rows, "track")[tid(1)]).toBeUndefined();

      ok(run(sql, A, "undo", { opId: out.value!.op! }));
      expect(row(sql, sid(2))).toMatchObject({ parent_session: sid(1) });
      expect(row(sql, sid(1))).toMatchObject({ was_track: tid(1) });
      expect(of(old(sql).rows, "place")[sid(2)]).toMatchObject({ trackId: tid(1) });
    });
  });
});
