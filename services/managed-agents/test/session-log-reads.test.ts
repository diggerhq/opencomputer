import { describe, expect, it } from "vitest";

import { cursor } from "../src/durable/cursor.js";
import { type Blobs, PUSH_EVENTS_MOST } from "../src/actors/session-log/durable-object.js";
import { accessOf, agent, MATE_ID, member, openLog, OWNER_ID, platform } from "./session-log-kit.js";

/** Tracks and threads, spec 36.2, 37.1, 40.4, 40.10: who may read a log, the events cursor and `reset`, the publish to Live. */

const at = (epoch: number, seq: number) => cursor.encode("e", [epoch, seq]);
type Log = Awaited<ReturnType<typeof openLog>>;
const fill = (log: Log, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => log.ev(from + i, "x.y", null, { n: from + i }));

describe("a principal's reads", () => {
  it("answer only who may read the session, on every read", async () => {
    const log = await openLog({ access: accessOf({ audience: `member:${OWNER_ID}`, readers: ["agent:cs_parent"] }) });
    await log.stub.append(log.identity, 1, fill(log, 1, 3));
    const reads = (p: Parameters<typeof log.stub.accept>[0]) =>
      Promise.all([
        log.stub.summary(undefined, p),
        log.stub.events({}, p),
        log.stub.turns({}, p),
        log.stub.turn("tn_none", {}, p),
        log.stub.asks({}, p),
        log.stub.ask("ak_none", undefined, p),
        log.stub.subagents({}, p),
        log.stub.subagent("sa_none", undefined, p),
      ]);
    const errors = async (p: Parameters<typeof log.stub.accept>[0]) => (await reads(p)).map((r) => (r.ok ? "ok" : r.error));
    const allowed = ["ok", "ok", "ok", "turn_not_found", "ok", "ask_not_found", "ok", "subagent_not_found"];
    const refused = Array.from({ length: 8 }, () => "not_found");
    expect(await errors(member())).toEqual(allowed);
    expect(await errors(platform)).toEqual(allowed);
    expect(await errors(agent(log.sessionId))).toEqual(allowed);
    expect(await errors(agent("cs_parent"))).toEqual(allowed);
    // The audience is the owner's alone; another agent; another organization.
    expect(await errors(member(MATE_ID))).toEqual(refused);
    expect(await errors(agent("cs_stranger"))).toEqual(refused);
    expect(await errors(member(OWNER_ID, { org: "org_other" }))).toEqual(refused);
  });

  it("answer a person it is shared with, beyond the audience", async () => {
    const log = await openLog({ access: accessOf({ audience: `member:${OWNER_ID}`, writers: [`user:${OWNER_ID}`, `user:${MATE_ID}`], readers: [`user:${MATE_ID}`] }) });
    await log.stub.append(log.identity, 1, fill(log, 1, 2));
    expect((await log.stub.events({}, member(MATE_ID))).ok).toBe(true);
    expect((await log.stub.events({}, member("usr_stranger"))).ok).toBe(false);
    // Stopping it: a person who reads it; not one who does not.
    expect(await log.stub.accept(member(MATE_ID), { id: "in_mate", kind: "interrupt", body: {} })).toMatchObject({ ok: true });
    expect(await log.stub.accept(member("usr_stranger"), { id: "in_stranger", kind: "interrupt", body: {} })).toEqual({ ok: false, code: "not_found" });
  });

  it("judge an agent the held access refuses once more by Org's rows as they are now, and keep them", async () => {
    // A person's actor may read their threads, and a log from before it was made was not told.
    const log = await openLog();
    await log.stub.append(log.identity, 1, fill(log, 1, 2));
    expect((await log.stub.events({}, member())).ok).toBe(true);
    log.fakes.access = accessOf({ ...log.fakes.access, readers: ["agent:cs_actor"] });
    const before = log.fakes.accessReads;
    expect((await log.stub.events({}, agent("cs_actor"))).ok).toBe(true);
    expect((await log.stub.events({}, agent("cs_actor"))).ok).toBe(true);
    expect(log.fakes.accessReads).toBe(before + 1);
    expect(await log.stub.events({}, agent("cs_stranger"))).toEqual({ ok: false, error: "not_found" });
    expect(await log.stub.events({}, member("usr_stranger", { org: "org_other" }))).toEqual({ ok: false, error: "not_found" });
  });

  it("answer not_found for a session Org does not have", async () => {
    const log = await openLog({ access: null });
    expect(await log.stub.events({}, member())).toEqual({ ok: false, error: "not_found" });
    expect(await log.stub.watch(member(), Date.now() + 60_000)).toBeNull();
  });

  it("carry the summary Org receives, and never wait", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, fill(log, 1, 2));
    await log.stub.accept(member(), { id: "tn_a", kind: "turn", body: { input: "hello" } });
    expect(await log.stub.summary(undefined, member())).toMatchObject({ ok: true, summary: { lastSeq: 2, revision: 2, lastAgentSeq: 0, agentTitle: null, inbox: [{ id: "tn_a", text: "hello" }] } });
    const began = Date.now();
    expect(await log.stub.summary(9, member())).toMatchObject({ ok: false, error: "unavailable", lastSeq: 2 });
    expect(await log.stub.events({ after: at(1, 2) }, member())).toMatchObject({ ok: true, events: [], cursor: at(1, 2) });
    expect(Date.now() - began).toBeLessThan(1_000);
  });
});

describe("the events read", () => {
  it("pages by cursor: after the last event returned, or the one given", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, fill(log, 1, 5));
    const first = await log.stub.events({ limit: 2 }, member());
    expect(first).toMatchObject({ ok: true, cursor: at(1, 2), hasMore: true });
    if (!first.ok) throw new Error("refused");
    const rest = await log.stub.events({ after: first.cursor }, member());
    expect(rest).toMatchObject({ ok: true, cursor: at(1, 5), hasMore: false });
    if (!rest.ok) throw new Error("refused");
    expect(rest.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(await log.stub.events({ after: rest.cursor }, member())).toMatchObject({ ok: true, events: [], cursor: at(1, 5) });
  });

  it("answers reset for what is no cursor, and for one past the log's end", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, fill(log, 1, 5));
    for (const after of ["3", "nonsense", "f1.3", at(2, 1)]) expect(await log.stub.events({ after }, member())).toEqual({ ok: false, error: "reset", cursor: null });
    expect(await log.stub.events({ after: at(1, 6) }, member())).toEqual({ ok: false, error: "reset", cursor: at(1, 5), seq: 5 });
  });

  it("across an epoch change: reads on below the new epoch's first seq, reset at or past it", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, fill(log, 1, 6));
    // The new epoch starts at seq 5: the old 5 and 6 are gone.
    await log.stub.append(log.identity, 2, fill(log, 5, 7));
    const on = await log.stub.events({ after: at(1, 3) }, member());
    expect(on).toMatchObject({ ok: true, cursor: at(2, 7) });
    if (!on.ok) throw new Error("refused");
    expect(on.events.map((e) => e.seq)).toEqual([4, 5, 6, 7]);
    expect(await log.stub.events({ after: at(1, 4) }, member())).toMatchObject({ ok: true, cursor: at(2, 7) });
    // What the reader holds past seq 4 is not in the log any more: it may keep up to 4.
    expect(await log.stub.events({ after: at(1, 5) }, member())).toEqual({ ok: false, error: "reset", cursor: at(2, 4), seq: 4 });
    expect(await log.stub.events({ after: at(1, 6) }, member())).toEqual({ ok: false, error: "reset", cursor: at(2, 4), seq: 4 });
    // Following the reset reads the new epoch's events.
    expect(await log.stub.events({ after: at(2, 4) }, member())).toMatchObject({ ok: true, events: [{ seq: 5 }, { seq: 6 }, { seq: 7 }] });
    // A later epoch that starts higher does not hide what the one between rewrote.
    await log.stub.append(log.identity, 3, fill(log, 8, 8));
    expect(await log.stub.events({ after: at(1, 6) }, member())).toEqual({ ok: false, error: "reset", cursor: at(3, 4), seq: 4 });
    expect(await log.stub.events({ after: at(2, 6) }, member())).toMatchObject({ ok: true, events: [{ seq: 7 }, { seq: 8 }], cursor: at(3, 8) });
  });
});

describe("watch and the publish to Live", () => {
  it("publishes an append's events while Live holds the lease, and not after", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, fill(log, 1, 2));
    await log.flush();
    expect(log.fakes.published).toEqual([]);
    expect(await log.stub.watch(member(MATE_ID, { audiences: [] }), Date.now() + 60_000)).toBeNull();
    expect(await log.stub.watch(member(), Date.now() + 60_000)).toEqual({ head: at(1, 2), machine: "mc_0000000000000001" });
    const events = fill(log, 3, 4);
    await log.stub.append(log.identity, 1, events);
    await log.flush();
    expect(log.fakes.published).toEqual([{ topic: `events:${log.sessionId}`, value: { from: at(1, 2), to: at(1, 4), events } }]);
    // The lease passes: nothing more.
    await log.inside((instance) => {
      (instance as unknown as { meta: { watchedUntil: number } }).meta.watchedUntil = Date.now() - 1;
    });
    await log.stub.append(log.identity, 1, fill(log, 5, 5));
    await log.flush();
    expect(log.fakes.published.length).toBe(1);
  });

  it("appends stored while Live is being told join in one push: a reader of a burst is sent all of it", async () => {
    const log = await openLog({ publishMs: 20 });
    await log.stub.watch(member(), Date.now() + 600_000);
    const batches = [1, 2, 3, 4].map((n) => fill(log, n, n));
    // As the Computer sends a burst: each before the one ahead of it is answered.
    const results = await Promise.all(batches.map((events) => log.stub.append(log.identity, 1, events)));
    expect(results.map((r) => r.ok && r.ack)).toEqual([1, 2, 3, 4]);
    await new Promise((r) => setTimeout(r, 60));
    await log.flush();
    const ranges = log.fakes.published.map(({ value }) => ("head" in value ? value : { from: value.from, to: value.to, seqs: value.events.map((e) => e.seq) }));
    // Every event once, each push from where the one before it ended.
    expect(ranges.flatMap((r) => ("seqs" in r ? r.seqs : []))).toEqual([1, 2, 3, 4]);
    expect(ranges[0]).toMatchObject({ from: at(0, 0) });
    for (let i = 1; i < ranges.length; i++) expect(ranges[i]).toMatchObject({ from: (ranges[i - 1] as { to: string }).to });
    expect(ranges.at(-1)).toMatchObject({ to: at(1, 4) });
  });

  it("a new epoch's append does not join the push before it, nor does one past the bound", async () => {
    const log = await openLog({ publishMs: 20 });
    await log.stub.watch(member(), Date.now() + 600_000);
    await Promise.all([log.stub.append(log.identity, 1, fill(log, 1, 1)), log.stub.append(log.identity, 1, fill(log, 2, 2)), log.stub.append(log.identity, 2, fill(log, 2, 2))]);
    await new Promise((r) => setTimeout(r, 60));
    await log.flush();
    // The second is replaced by the truncating one, which says its own range alone: a reader at the first reads.
    expect(log.fakes.published.map(({ value }) => ("head" in value ? value : [value.from, value.to]))).toEqual([
      [at(0, 0), at(1, 1)],
      [at(1, 2), at(2, 2)],
    ]);
    log.fakes.published.length = 0;
    await Promise.all([log.stub.append(log.identity, 2, fill(log, 3, 3)), log.stub.append(log.identity, 2, fill(log, 4, 3 + PUSH_EVENTS_MOST)), log.stub.append(log.identity, 2, fill(log, 4 + PUSH_EVENTS_MOST, 4 + PUSH_EVENTS_MOST))]);
    await new Promise((r) => setTimeout(r, 60));
    await log.flush();
    expect(log.fakes.published.map(({ value }) => ("head" in value ? value : [value.from, value.to]))).toEqual([
      [at(2, 2), at(2, 3)],
      [at(2, 3 + PUSH_EVENTS_MOST), at(2, 4 + PUSH_EVENTS_MOST)],
    ]);
  });

  it("retries with the head alone", async () => {
    const log = await openLog({ publishFails: true });
    await log.stub.watch(member(), Date.now() + 600_000);
    await log.stub.append(log.identity, 1, fill(log, 1, 2));
    await log.flush(Date.now());
    log.fakes.publishFails = false;
    await log.flush();
    expect(log.fakes.published).toEqual([{ topic: `events:${log.sessionId}`, value: { head: at(1, 2) } }]);
    const owes = (l: Log) => l.inside((_, state) => state.storage.sql.exec("SELECT 1 FROM _owed WHERE key = 'live:events'").toArray().length);
    expect(await owes(log)).toBe(0);
  });
});

describe("destroy", () => {
  it("empties the log's storage and removes its blobs", async () => {
    const log = await openLog();
    const store = new Map<string, string>();
    const blobs: Blobs = {
      put: async (key, json) => void store.set(key, json),
      get: async (key) => store.get(key) ?? null,
      removeAll: async (prefix) => {
        for (const key of [...store.keys()]) if (key.startsWith(prefix)) store.delete(key);
      },
    };
    store.set("sessions/org_test/cs_other/events/1-1.json", "{}");
    await log.inside((instance) => {
      instance.blobs = blobs;
    });
    await log.stub.append(log.identity, 1, [log.ev(1, "x.y", null, { big: "z".repeat(9_000) })]);
    await log.inside((instance) => instance.spilling);
    await log.stub.accept(member(), { id: "tn_a", kind: "turn", body: { input: "a" } });
    expect([...store.keys()].filter((key) => key.includes(log.sessionId)).length).toBe(1);
    await log.stub.destroy();
    expect([...store.keys()]).toEqual(["sessions/org_test/cs_other/events/1-1.json"]);
    expect(await log.stub.inbox()).toEqual({ entries: [], epoch: 0, lastSeq: 0 });
    expect(await log.stub.events({}, member())).toMatchObject({ ok: true, events: [], lastSeq: 0 });
    expect(await log.inside((_, state) => state.storage.sql.exec("SELECT 1 FROM _owed").toArray().length)).toBe(0);
  });
});
