// Design 029, the move of a log to another object: who owns the rows at every step a move can stop at. A move cancelled
// before its target holds a whole copy, a source deleted while it is reserved, a commit delayed past a restart, a key that
// is wrong or absent, and an answer of the source that explains nothing. A cancelled target ends as a record that refuses
// by its name; a target with a whole copy is cleared by nothing but its source's own word.
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickTarget } from "../src/actors/relocate-transport.js";
import type { SessionLogDurableObject } from "../src/actors/session-log/durable-object.js";
import { openLog } from "./session-log-kit.js";

const ns = (env as unknown as { SESSION_LOG: DurableObjectNamespace<SessionLogDurableObject> }).SESSION_LOG;
type Log = Awaited<ReturnType<typeof openLog>>;
const a = (log: Log) => log.object as unknown as DurableObjectStub<SessionLogDurableObject>;
const inside = <T,>(stub: DurableObjectStub<SessionLogDurableObject>, fn: (instance: SessionLogDurableObject, state: DurableObjectState) => T | Promise<T>) => runInDurableObject(stub as never, fn as never) as Promise<T>;
const until = async (what: () => Promise<boolean>) => {
  for (let i = 0; i < 400; i++) {
    if (await what()) return;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error("never");
};

type Port = Record<string, (...x: never[]) => unknown>;
type Inner = { reloc: { hooks: { source: (id: string) => Port }; reservation: unknown; receive(where: string, decision: unknown): void; binding: { state: string } | null; held: string | null } };
/** Puts the test between a target and its source, on the instance that runs now: the calls `over` names are answered by it, given the real port. */
const between = (b: DurableObjectStub<SessionLogDurableObject>, over: (real: Port) => Port) =>
  inside(b, (instance) => {
    const reloc = (instance as unknown as Inner).reloc;
    const real = reloc.hooks.source;
    reloc.hooks.source = (id) => {
      const to = real(id);
      const mine = over(to);
      return Object.fromEntries(["relocBatch", "relocCommit", "relocCancel", "relocDecision", "relocRewrite"].map((call) => [call, mine[call] ?? ((...x: never[]) => to[call]!(...x))]));
    };
  });
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** A stalled copy: every page is asked for this much later. */
const slowPages = (b: DurableObjectStub<SessionLogDurableObject>, ms: number) => between(b, (to) => ({ relocBatch: async (...x) => (await wait(ms), to.relocBatch!(...x)) }));
/** The target takes a whole copy and its commit never reaches the source; then its instance is lost. It holds the copy, stored, and nothing else. */
async function copied(b: DurableObjectStub<SessionLogDurableObject>) {
  await between(b, () => ({ relocCommit: async () => Promise.reject(new Error("the commit was lost")) }));
  expect(await inside(b, (instance) => instance.relocPull().then(() => "pulled", () => "lost"))).toBe("lost");
  await evictDurableObject(b);
  const status = (await b.relocStatus()) as unknown as { probeKey: string; binding: { copiedRev: number; copy: number; source: string; state: string } };
  expect(status.binding.state).toBe("prepared");
  expect(status.probeKey).toBeTruthy();
  return status;
}
/** A decision delivered to the target by hand, as a reply that arrives late would be. */
const late = (b: DurableObjectStub<SessionLogDurableObject>, decision: object) =>
  inside(b, (instance) => {
    const reloc = (instance as unknown as Inner).reloc;
    reloc.receive("watch", decision);
    return { after: reloc.binding?.state, held: reloc.held };
  });
const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
afterEach(() => void errors.mockClear());
/** The invariant's events said so far in this test. */
const heldEvents = () => errors.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('"move.target_held"')).map((line) => JSON.parse(line) as { why: string; where: string; copiedRev: number | null });
const stateOf = async (stub: DurableObjectStub<SessionLogDurableObject>) => ((await stub.relocStatus()) as unknown as { binding: { state: string } }).binding.state;

const keyAt = async (stub: DurableObjectStub<SessionLogDurableObject>) => ((await stub.relocStatus()) as unknown as { probeKey: string | null }).probeKey;
const shapeAt = async (stub: DurableObjectStub<SessionLogDurableObject>) => ((await stub.relocStatus()) as unknown as { shape: string }).shape;
let attempts = 0;
/** A log with rows of `pages` answers, reserved for a new target that is prepared and has asked for nothing. */
async function reserved(pages = 1) {
  const log = await openLog();
  await log.stub.append(log.identity, 1, [log.ev(1, "x.y", null, {}), log.ev(2, "x.y", null, {})]);
  await log.flush();
  if (pages > 1) await inside(a(log), (_i, state) => { for (let n = 0; n < pages * 4 - 2; n++) state.storage.sql.exec("INSERT INTO _idem (key, hash, result, expires) VALUES (?, 'h', ?, 0)", `big:${n}`, `${n}:`.repeat(1024 * 512).slice(0, 1024 * 1024)); });
  const attempt = `at_${++attempts}`;
  const target = pickTarget(ns as never);
  const b = ns.get(ns.idFromString(target));
  const got = await a(log).relocReserve({ attempt, target, city: null });
  if (!got.ok) throw new Error(`reserve: ${got.code} ${got.why ?? ""}`);
  expect(await b.relocPrepare(got.reservation)).toEqual({ ok: true });
  return { log, attempt, target, b, reservation: got.reservation };
}
/** What a cancelled target is, now and after it starts again. */
async function isARecord(b: DurableObjectStub<SessionLogDurableObject>, log: Log, why: string) {
  const look = async () => {
    const status = (await b.relocStatus()) as unknown as { binding: { state: string; why: string }; events: number };
    expect(status.binding).toMatchObject({ state: "cancelled", why });
    expect(status.events).toBe(0);
    const left = await inside(b, async (_i, state) => ({
      alarm: await state.storage.getAlarm(),
      rows: state.storage.sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM _idem) + (SELECT COUNT(*) FROM _alarm) + (SELECT COUNT(*) FROM _owed) + (SELECT COUNT(*) FROM inbox) AS n").one().n,
      schema: state.storage.sql.exec<{ applied: number }>("SELECT applied FROM _migrations").one().applied,
    }));
    expect(left.alarm).toBeNull();
    expect(left.rows).toBe(0);
    expect(left.schema).toBeGreaterThan(0);
    // Refused by the name it was to serve, and by nothing wider.
    expect(await (b as unknown as Log["stub"]).append(log.identity, 1, [])).toEqual({ objectRefusal: "object_unbound", owner: `log:${log.sessionId}` });
    expect(await runDurableObjectAlarm(b)).toBe(false);
  };
  await look();
  // The instance is lost: the object opens over the tables it has (no schema step runs again) and is the same record.
  await evictDurableObject(b);
  await look();
}

describe("a move cancelled before the target holds a whole copy", () => {
  it("before page one: the target's own look takes the cancel", async () => {
    const { log, attempt, b } = await reserved();
    expect(await a(log).relocCancel(attempt, "operator")).toMatchObject({ decision: "cancel" });
    expect(await runDurableObjectAlarm(b)).toBe(true);
    await isARecord(b, log, "operator");
  });

  it("before page one, the instance lost first: the same", async () => {
    const { log, attempt, b } = await reserved();
    await a(log).relocCancel(attempt, "operator");
    await evictDurableObject(b);
    expect(await runDurableObjectAlarm(b)).toBe(true);
    await isARecord(b, log, "operator");
  });

  it("mid-copy, told by the next page", async () => {
    const { log, attempt, b } = await reserved(2);
    await slowPages(b, 150);
    const pull = b.relocPull();
    await until(() => inside(b, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _idem").one().n > 0));
    await a(log).relocCancel(attempt, "operator");
    expect(await pull).toMatchObject({ outcome: "cancelled", pages: 2 });
    await isARecord(b, log, "operator");
  });

  it("mid-copy, told by its own look while a page is out: the page is not written", async () => {
    const { log, attempt, b } = await reserved(2);
    await slowPages(b, 150);
    const pull = b.relocPull();
    await until(() => inside(b, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _idem").one().n > 0));
    await a(log).relocCancel(attempt, "operator");
    expect(await runDurableObjectAlarm(b)).toBe(true);
    expect(((await b.relocStatus()) as unknown as { binding: { state: string } }).binding.state).toBe("cancelled");
    expect(await pull).toMatchObject({ outcome: "cancelled" });
    await isARecord(b, log, "operator");
  });

  it("an attempt the source never reserved (a tombstone) is a cancel too", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, [log.ev(1, "x.y", null, {})]);
    const target = pickTarget(ns as never);
    const b = ns.get(ns.idFromString(target));
    const source = (await a(log).relocStatus()).id;
    await a(log).relocCancel("at_never", "operator", target);
    expect(await b.relocPrepare({ kind: "log", name: log.sessionId, org: "org_test", source, generation: 1, attempt: "at_never", target, city: null, at: 0, asked: 0, predecessors: [source] })).toEqual({ ok: true });
    expect(await runDurableObjectAlarm(b)).toBe(true);
    await isARecord(b, log, "operator");
  });

  it("a cancel for another target, or another attempt, changes nothing", async () => {
    const { log, attempt, b, target } = await reserved();
    const other = pickTarget(ns as never);
    const say = (decision: object) => late(b, { attempt, generation: 1, target, decision: "cancel", at: 0, why: "x", ...decision });
    expect(await say({ target: other })).toMatchObject({ after: "prepared" });
    expect(await say({ attempt: "at_other" })).toMatchObject({ after: "prepared" });
    expect(await say({ generation: 7 })).toMatchObject({ after: "prepared" });
    // A commit with no whole copy is not one.
    expect(await say({ decision: "commit", rev: 0 })).toMatchObject({ after: "prepared" });
    // Each was said, as something the source should never send; none cleared the target.
    expect(heldEvents().map((event) => event.why)).toEqual(["unmatched_cancel", "unmatched_commit"]);
    expect(await say({})).toEqual({ after: "cancelled", held: null });
    await a(log).relocCancel(attempt, "x");
  });
});

describe("a source deleted while it is reserved", () => {
  it("stores the cancel with what it keeps, and the same attempt hears it after a restart", async () => {
    const { log, attempt, target, b } = await reserved(2);
    await slowPages(b, 150);
    const pull = b.relocPull();
    await until(() => inside(b, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _idem").one().n > 0));
    await log.stub.destroy();
    const decided = { attempt, target, decision: "cancel", why: "destroyed", generation: 1 };
    expect((await a(log).relocStatus()) as unknown).toMatchObject({ reservation: null, decisions: [decided] });
    await evictDurableObject(a(log));
    expect((await a(log).relocStatus()) as unknown).toMatchObject({ reservation: null, decisions: [decided] });
    expect(await pull).toMatchObject({ outcome: "cancelled" });
    await isARecord(b, log, "destroyed");
    // The attempt is decided for good: it reserves nothing again, and a target that asks is told.
    expect(await a(log).relocReserve({ attempt, target, city: null })).toMatchObject({ ok: false, code: "decided", decision: decided });
    expect(await a(log).relocDecision(attempt)).toMatchObject({ decision: decided, reserved: false });
    expect(await a(log).relocBatch(attempt, null)).toMatchObject({ ok: false, decision: decided });
    expect(await a(log).relocCommit(attempt, 0, await shapeAt(a(log)), "k")).toMatchObject({ ok: true, decision: decided });
  });

  it("deleted before the target asked for anything: the target's look finds the cancel", async () => {
    const { log, b } = await reserved();
    await log.stub.destroy();
    await evictDurableObject(a(log));
    expect(await runDurableObjectAlarm(b)).toBe(true);
    await isARecord(b, log, "destroyed");
  });

  /** The target's alarm fires and its instance is lost while it waits for the source's answer: what alarm is left. */
  const lostInTheLook = (b: DurableObjectStub<SessionLogDurableObject>) =>
    inside(b, async (instance, state) => {
      // The platform's alarm is spent when it fires.
      await state.storage.deleteAlarm();
      const reloc = (instance as unknown as { reloc: { hooks: { source: (id: string) => unknown } } }).reloc;
      reloc.hooks.source = () => ({ relocDecision: () => new Promise(() => {}) });
      void instance.alarm();
      return state.storage.getAlarm();
    });

  it("a copied target whose commit answer was lost, killed in its look with no later traffic, activates by its own alarm", async () => {
    const { log, attempt, b } = await reserved();
    const rev = (await copied(b)).binding.copiedRev;
    // The source commits and forwards; its answer never reaches the target.
    await a(log).relocCommit(attempt, rev, await shapeAt(a(log)), (await keyAt(b))!);
    expect(((await a(log).relocStatus()) as unknown as { forward: unknown }).forward).toBeTruthy();
    expect(await lostInTheLook(b)).not.toBeNull();
    await evictDurableObject(b);
    expect(await runDurableObjectAlarm(b)).toBe(true);
    expect(((await b.relocStatus()) as unknown as { binding: { state: string } }).binding.state).toBe("active");
  });

  it("a prepared target whose source cancelled, killed in its look with no later traffic, becomes a record by its own alarm", async () => {
    const { log, attempt, target, b } = await reserved();
    await a(log).relocCancel(attempt, "gone", target);
    expect(await lostInTheLook(b)).not.toBeNull();
    await evictDurableObject(b);
    expect(await runDurableObjectAlarm(b)).toBe(true);
    await isARecord(b, log, "gone");
  });

  /** What the copy's tables hold: the rows of the big table and of the events counted, and every value of both in one figure. */
  const rowsOf = (stub: DurableObjectStub<SessionLogDurableObject>) =>
    inside(stub, (_i, state) => {
      let hash = 0x811c9dc5;
      for (const table of ["_idem", "events"]) for (const row of state.storage.sql.exec(`SELECT rowid, * FROM ${table} ORDER BY rowid`).raw()) for (const value of row) {
        const text = String(value);
        for (let at = 0; at < text.length; at++) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193) >>> 0;
      }
      return {
        idem: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _idem").one().n,
        bytes: state.storage.sql.exec<{ n: number }>("SELECT COALESCE(SUM(LENGTH(result)), 0) AS n FROM _idem").one().n,
        events: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events").one().n,
        content: hash,
      };
    });
  /** A rollout reaches the source: a schema step that makes an empty table sorting before every other. No row changes, so no revision does. */
  const step = (stub: DurableObjectStub<SessionLogDurableObject>) =>
    inside(stub, (_i, state) => {
      state.storage.sql.exec('CREATE TABLE "_aaa_new" (k INTEGER PRIMARY KEY, v TEXT)');
      state.storage.sql.exec("UPDATE _migrations SET applied = applied + 1 WHERE k = 1");
    });

  it("a schema step at the source between two pages: the next page is not written, and the copy is taken again whole", async () => {
    const { log, b } = await reserved(3);
    const before = await rowsOf(a(log));
    const rev = ((await a(log).relocStatus()) as unknown as { rev: number }).rev;
    await slowPages(b, 150);
    const pull = b.relocPull();
    await until(async () => (await rowsOf(b)).idem > 0);
    await step(a(log));
    expect(((await a(log).relocStatus()) as unknown as { rev: number }).rev).toBe(rev);
    const report = await pull;
    // The target is on the older step: it waits for its own rollout, and holds nothing half-written meanwhile.
    expect(report.reasons[0]).toBe("schema changed during the copy");
    expect(report.reasons.slice(1).every((why: string) => why.startsWith("schema: source"))).toBe(true);
    expect(report.outcome).toBe("cancelled");
    expect(((await a(log).relocStatus()) as unknown as { forward: unknown }).forward).toBeFalsy();
    expect(await rowsOf(a(log))).toEqual(before);
  });

  it("a schema step at the source between the last page and the commit: the commit is refused, and nothing is activated", async () => {
    const { log, attempt, b } = await reserved();
    const held = await copied(b);
    const shape = await shapeAt(a(log));
    await step(a(log));
    expect(await shapeAt(a(log))).not.toBe(shape);
    expect(await a(log).relocCommit(attempt, held.binding.copiedRev, shape, (await keyAt(b))!)).toEqual({ ok: false, code: "schema" });
    expect(((await a(log).relocStatus()) as unknown as { forward: unknown }).forward).toBeFalsy();
    expect(((await b.relocStatus()) as unknown as { binding: { state: string } }).binding.state).toBe("prepared");
  });

  it("a copy taken again gives up the old copy's key before a row is replaced: a late commit for the old copy activates nothing", async () => {
    const { log, attempt, target, b, reservation } = await reserved(3);
    const old = await copied(b);
    const oldKey = [old.binding.source, attempt, reservation.generation, target, old.binding.copiedRev, old.binding.copy].join("|");
    const full = await rowsOf(b);
    // The source changes: the old copy is stale, and the next pull replaces it page by page.
    await log.stub.append(log.identity, 3, [log.ev(3, "x.y", null, {})]);
    const want = await rowsOf(a(log));
    await slowPages(b, 150);
    const pull = b.relocPull();
    await until(async () => { const now = await rowsOf(b); return now.idem > 0 && now.idem < full.idem; });
    const mid = (await b.relocStatus()) as unknown as { binding: { copiedRev: number | null; state: string } };
    expect(mid.binding).toMatchObject({ state: "prepared", copiedRev: null });
    expect(oldKey).toBe(old.probeKey);
    expect(await late(b, { attempt, generation: reservation.generation, target, decision: "commit", at: Date.now(), rev: old.binding.copiedRev, key: oldKey })).toMatchObject({ after: "prepared" });
    expect((await pull).outcome).toBe("active");
    expect(await rowsOf(b)).toEqual(want);
  });

  it("a pull over a copy whose commit answer was lost asks for the decision first: it activates and replaces no row", async () => {
    const { log, attempt, b } = await reserved();
    const rev = (await copied(b)).binding.copiedRev;
    await a(log).relocCommit(attempt, rev, await shapeAt(a(log)), (await keyAt(b))!);
    const report = await b.relocPull();
    expect([report.outcome, report.pages]).toEqual(["active", 0]);
  });

  /**
   * The target sends its commit for a whole copy and loses its instance with the request still on its way. What is held
   * here is the request itself, as the target sent it: it reaches the source only when the test lets it.
   */
  async function commitInTransit() {
    const made = await reserved(3);
    const sent: { args: [string, number, string, string] | null } = { args: null };
    await inside(made.b, (instance) => {
      const reloc = (instance as unknown as { reloc: { hooks: { source: (id: string) => Record<string, (...x: never[]) => unknown> } } }).reloc;
      const real = reloc.hooks.source;
      reloc.hooks.source = (id) => {
        const to = real(id);
        return {
          relocBatch: (...x) => to.relocBatch!(...x),
          relocDecision: (...x) => to.relocDecision!(...x),
          relocCommit: (...x) => ((sent.args = x as never), new Promise(() => {})),
        };
      };
      void instance.relocPull();
    });
    await until(async () => sent.args !== null);
    const key = await keyAt(made.b);
    expect(sent.args![3]).toBe(key);
    await evictDurableObject(made.b);
    const deliver = () => a(made.log).relocCommit(...sent.args!);
    const owners = async () => {
      const source = (await a(made.log).relocStatus()) as unknown as { forward: { to: string } | null; reservation: unknown; decisions: { decision: string; key?: string }[] };
      const target = (await made.b.relocStatus()) as unknown as { binding: { state: string } };
      return { forward: source.forward?.to ?? null, reserved: source.reservation !== null, decided: source.decisions.map((d) => [d.decision, d.key]), target: target.binding.state };
    };
    return { ...made, key, deliver, owners };
  }

  it("a commit still on its way when the new instance asks: it arrives first, and the target activates on the copy it holds", async () => {
    const { log, target, b, key, deliver, owners } = await commitInTransit();
    const want = await rowsOf(a(log));
    expect(await deliver()).toMatchObject({ ok: true, decision: { decision: "commit", key } });
    const report = await b.relocPull();
    expect([report.outcome, report.pages]).toEqual(["active", 0]);
    expect(await owners()).toEqual({ forward: target, reserved: false, decided: [["commit", key]], target: "active" });
    expect(await rowsOf(b)).toEqual(want);
  });

  it("a commit still on its way when the new instance asks: the ask arrives first and gives that copy up at the source, the commit is refused for good, and the target commits a new copy", async () => {
    const { log, target, b, key, deliver, owners } = await commitInTransit();
    const want = await rowsOf(a(log));
    // The new instance asks first; the source has no decision and gives the old copy up in its answer. The first page waits.
    await slowPages(b, 200);
    const pull = b.relocPull();
    await until(async () => (await keyAt(b)) === null);
    // The delayed commit now reaches the source, before the next page is asked for: under the old code it won, and nobody owned the log.
    expect(await deliver()).toEqual({ ok: false, code: "retired" });
    expect(await owners()).toEqual({ forward: null, reserved: true, decided: [], target: "prepared" });
    expect(await deliver()).toEqual({ ok: false, code: "retired" });
    const report = await pull;
    expect(report.outcome).toBe("active");
    const after = await owners();
    expect(after).toMatchObject({ forward: target, reserved: false, target: "active" });
    expect(after.decided).toHaveLength(1);
    expect(after.decided[0]![0]).toBe("commit");
    expect(after.decided[0]![1]).not.toBe(key);
    expect(await rowsOf(b)).toEqual(want);
    // The old copy's commit, later still, is told the one decision and changes nothing.
    expect(await deliver()).toMatchObject({ ok: true, decision: { key: after.decided[0]![1] } });
    expect(await owners()).toEqual(after);
  });
});

describe("a commit is of one copy, named by its key", () => {
  it("the target takes a commit only with exactly its key: an absent key or another's activates nothing, and is said once", async () => {
    const { attempt, target, b, reservation } = await reserved();
    const held = await copied(b);
    const commit = { attempt, generation: reservation.generation, target, decision: "commit", at: Date.now(), rev: held.binding.copiedRev };
    expect(await late(b, commit)).toMatchObject({ after: "prepared" });
    expect(await late(b, { ...commit, key: `${held.probeKey}0` })).toMatchObject({ after: "prepared" });
    expect(await late(b, { ...commit, key: "rig" })).toMatchObject({ after: "prepared" });
    // One event for the one reason and copy, however often it is heard.
    expect(heldEvents()).toMatchObject([{ why: "unmatched_commit", where: "watch", copiedRev: held.binding.copiedRev }]);
    expect(await late(b, { ...commit, key: held.probeKey })).toEqual({ after: "active", held: null });
  });

  it("the source refuses a commit whose key is missing or not of this reservation's copy, records nothing under it, and still commits the real one", async () => {
    const { log, attempt, b } = await reserved();
    const held = await copied(b);
    const shape = await shapeAt(a(log));
    const rev = held.binding.copiedRev;
    const parts = held.probeKey.split("|");
    const invalidCopies = ["0", "01", "9007199254740992"].map((copy) => [...parts.slice(0, -1), copy].join("|"));
    const wrong = [undefined, "", "rig", ...invalidCopies, [...parts.slice(0, -2), `0${rev}`, 1].join("|"), `${held.probeKey}|1`, [...parts.slice(0, -2), rev + 1, parts.at(-1)].join("|"), [...parts.slice(0, 2), 9, ...parts.slice(3)].join("|"), ["x", ...parts.slice(1)].join("|")];
    for (const key of wrong) expect([key, await a(log).relocCommit(attempt, rev, shape, key as never)]).toEqual([key, { ok: false, code: "key" }]);
    // Nor is anything given up under a key that is not one.
    for (const key of ["rig", ...invalidCopies, ["x", ...parts.slice(1)].join("|")]) expect(await a(log).relocDecision(attempt, key)).toEqual({ decision: null, reserved: true });
    expect((await a(log).relocStatus()) as unknown).toMatchObject({ forward: null, decisions: [], reservation: { attempt } });
    expect(await a(log).relocCommit(attempt, rev, shape, held.probeKey)).toMatchObject({ ok: true, decision: { decision: "commit", key: held.probeKey } });
    expect((await b.relocPull()).outcome).toBe("active");
  });
});

describe("a target its source cannot explain keeps what it has, and says so", () => {
  const rows = (stub: DurableObjectStub<SessionLogDurableObject>) => inside(stub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM events) + (SELECT COUNT(*) FROM _idem) AS n").one().n);
  const alarmIn = (stub: DurableObjectStub<SessionLogDurableObject>) => inside(stub, async (_i, state) => ((await state.storage.getAlarm()) ?? 0) - Date.now());
  /** The source loses its reservation and stores no decision: what no step of the move does. */
  const forgets = (stub: DurableObjectStub<SessionLogDurableObject>) =>
    inside(stub, (instance, state) => {
      state.storage.sql.exec("DELETE FROM _reloc WHERE key = 'reservation'");
      (instance as unknown as Inner).reloc.reservation = null;
    });

  it("a committed decision that does not match, heard at the commit, the watch, the door and a page: held each time, never cancelled, one event for a copy", async () => {
    const { log, attempt, target, b, reservation } = await reserved();
    const held = await copied(b);
    const had = await rows(b);
    const other = { attempt, generation: reservation.generation, target, decision: "commit", at: Date.now(), rev: held.binding.copiedRev, key: "another" };
    // The pull's first ask.
    await between(b, () => ({ relocDecision: async () => ({ decision: other, reserved: false }), relocCommit: async () => ({ ok: true, decision: other }), relocBatch: async () => ({ ok: false, decision: other }) }));
    expect((await b.relocPull()).outcome).toBe("held");
    expect(heldEvents()).toMatchObject([{ why: "unmatched_commit", where: "pull" }]);
    expect(await alarmIn(b)).toBeGreaterThan(30_000);
    // The watch: it looks again slowly, not every second.
    expect(await runDurableObjectAlarm(b)).toBe(true);
    expect(await alarmIn(b)).toBeGreaterThan(30_000);
    // The door: a caller is told to come back, and runs nothing.
    expect(await (b as unknown as Log["stub"]).append(log.identity, 1, []).then(() => "ran", (error: Error) => error.message)).toContain("object_temporarily_unavailable");
    expect([await stateOf(b), await rows(b), heldEvents().length]).toEqual(["prepared", had, 1]);

    // The commit's own answer, and a page's, on a target that is asked for a copy.
    const again = await reserved();
    await between(again.b, () => ({ relocCommit: async () => ({ ok: true, decision: { ...other, attempt: again.attempt, target: again.target } }) }));
    errors.mockClear();
    expect((await again.b.relocPull()).outcome).toBe("held");
    expect(heldEvents()).toMatchObject([{ why: "unmatched_commit", where: "commit" }]);
    expect([await stateOf(again.b), await rows(again.b)]).toEqual(["prepared", await rows(a(again.log))]);
    const paged = await reserved();
    await between(paged.b, () => ({ relocBatch: async () => ({ ok: false, decision: { ...other, attempt: paged.attempt, target: paged.target } }) }));
    errors.mockClear();
    expect((await paged.b.relocPull()).outcome).toBe("held");
    expect(heldEvents()).toMatchObject([{ why: "unmatched_commit", where: "page", copiedRev: null }]);
    expect(await stateOf(paged.b)).toBe("prepared");
  });

  it("no decision and no reservation: a whole copy is kept at the watch and at the commit, and the source's later decision settles it", async () => {
    const { log, attempt, target, b } = await reserved();
    await copied(b);
    const had = await rows(b);
    await forgets(a(log));
    expect(await a(log).relocDecision(attempt)).toEqual({ decision: null, reserved: false });
    expect(await runDurableObjectAlarm(b)).toBe(true);
    expect((await b.relocPull()).outcome).toBe("held");
    expect([await stateOf(b), await rows(b)]).toEqual(["prepared", had]);
    expect(heldEvents()).toMatchObject([{ why: "no_reservation", where: "watch" }]);
    expect(await alarmIn(b)).toBeGreaterThan(30_000);
    // The same at the commit: the reservation goes while the commit is on its way.
    const at = await reserved();
    const way = { asked: false, go: false };
    await between(at.b, (to) => ({
      relocCommit: async (...x) => {
        way.asked = true;
        while (!way.go) await wait(5);
        return to.relocCommit!(...x);
      },
    }));
    errors.mockClear();
    const pull = at.b.relocPull();
    await until(async () => way.asked);
    await forgets(a(at.log));
    way.go = true;
    expect((await pull).outcome).toBe("held");
    expect(heldEvents()).toMatchObject([{ why: "no_reservation", where: "commit" }]);
    expect([await stateOf(at.b), await rows(at.b)]).toEqual(["prepared", await rows(a(at.log))]);
    // Reconciled against the source: once it stores its decision for the attempt, the target's own look takes it.
    await a(log).relocCancel(attempt, "operator", target);
    await evictDurableObject(b);
    expect(await runDurableObjectAlarm(b)).toBe(true);
    await isARecord(b, log, "operator");
  });

  it("a target with no whole copy and no reservation at its source is cleared, as before", async () => {
    const { log, b } = await reserved();
    await forgets(a(log));
    expect(await runDurableObjectAlarm(b)).toBe(true);
    await isARecord(b, log, "source has no reservation");
    expect(heldEvents()).toEqual([]);
  });

  it("the answer that gives a copy up is lost: the copy is kept, the ask is made again and answered the same, and a new copy is committed", async () => {
    const { log, attempt, target, b } = await reserved(3);
    const held = await copied(b);
    const want = await inside(a(log), (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _idem").one().n);
    await between(b, (to) => ({ relocDecision: async (...x) => (await to.relocDecision!(...x), Promise.reject(new Error("the answer was lost"))) }));
    expect(await inside(b, (instance) => instance.relocPull().then(() => "pulled", () => "lost"))).toBe("lost");
    await evictDurableObject(b);
    // The source gave the copy up; the target did not hear it and holds every row under the same key.
    expect(await a(log).relocCommit(attempt, held.binding.copiedRev, await shapeAt(a(log)), held.probeKey)).toEqual({ ok: false, code: "retired" });
    expect([await keyAt(b), await inside(b, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _idem").one().n)]).toEqual([held.probeKey, want]);
    const report = await b.relocPull();
    expect(report.outcome).toBe("active");
    const source = (await a(log).relocStatus()) as unknown as { forward: { to: string }; decisions: { decision: string; key: string }[] };
    expect(source.forward.to).toBe(target);
    expect(source.decisions).toHaveLength(1);
    expect(source.decisions[0]!.key).toBe(await inside(b, () => [held.binding.source, attempt, 1, target, held.binding.copiedRev, held.binding.copy + 1].join("|")));
    expect(heldEvents()).toEqual([]);
  });

  it("copies refused to the limit: the source's answer to the cancel decides, and a commit there is held on, not called a cancellation", async () => {
    const { attempt, target, b, reservation } = await reserved();
    await between(b, () => ({ relocCommit: async () => ({ ok: false, code: "changed" }), relocCancel: async () => ({ attempt, generation: reservation.generation, target, decision: "commit", at: Date.now(), rev: 1, key: "another" }) }));
    const report = await b.relocPull();
    expect([report.outcome, report.discards]).toEqual(["held", 6]);
    expect(await stateOf(b)).toBe("prepared");
    expect(heldEvents()).toMatchObject([{ why: "unmatched_commit", where: "pull" }]);
  });
});

describe("a log no move has touched", () => {
  const moves = (stub: DurableObjectStub<SessionLogDurableObject>) => inside(stub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_reloc' OR name LIKE '_reloc_%'").one().n);
  it("a first reservation during an in-flight write installs nothing, and a rejection releases the count", async () => {
    const log = await openLog();
    const stub = a(log);
    const want = { attempt: "at_busy", target: pickTarget(ns as never), city: null };
    await inside(stub, async (instance) => {
      const reloc = instance.reloc!;
      let reject!: () => void;
      const write = new Promise<void>((_, fail) => { reject = () => fail(new Error("write failed")); });
      reloc.track(write);
      const refused = await instance.relocReserve(want);
      const made = reloc.status().made;
      reject();
      await write.catch(() => undefined);
      expect(refused).toMatchObject({ ok: false, code: "busy" });
      expect(made).toBe(false);
      expect(reloc.inflight).toBe(0);
    });
    expect(await moves(stub)).toBe(0);
    expect(await stub.relocReserve(want)).toMatchObject({ ok: true });
    await stub.relocCancel(want.attempt, "operator");
  });

  it("has no table of the move's and no trigger on its own, before and after it is deleted; a reservation makes them", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, [log.ev(1, "x.y", null, {})]);
    await evictDurableObject(a(log));
    await log.stub.append(log.identity, 2, [log.ev(2, "x.y", null, {})]);
    expect(await moves(a(log))).toBe(0);
    const target = pickTarget(ns as never);
    expect(await a(log).relocReserve({ attempt: "at_lazy", target, city: null })).toMatchObject({ ok: true });
    expect(await moves(a(log))).toBeGreaterThan(3);
    await a(log).relocCancel("at_lazy", "operator");
    const other = await openLog();
    await other.stub.append(other.identity, 1, [other.ev(1, "x.y", null, {})]);
    await other.stub.destroy();
    expect(await moves(a(other))).toBe(0);
  });
});

