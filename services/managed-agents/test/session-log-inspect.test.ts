import { describe, expect, it } from "vitest";

import { cursor } from "../src/durable/cursor.js";
import type { Blobs } from "../src/actors/session-log/durable-object.js";
import { member, openLog } from "./session-log-kit.js";

/** Inspect's reads (work 026, 6.4 and 7.3): the events of one call, paging backward, a missing blob as a gap, and usage. */

const T1 = "tn_4m8q2x7c1v9b";
const T2 = "tn_9x2c7v1b4m8q";
const started = { model: "claude-opus-5-5", effort: "high", mode: "default" };
const received = (input: string) => ({ input, ifBusy: "queue", delivery: "started", interruptedTurnIds: [] });
const tool = (callId: string) => ({ toolName: "Bash", callId, parentCallId: null, title: "npm test", input: { command: "npm test" }, inputTruncated: false });
const done = (callId: string) => ({ toolName: "Bash", callId, parentCallId: null, output: "ok", outputTruncated: false, durationMs: 3 });
const usage = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens, reasoningTokens: 1, cachedTokens: 2, cacheWriteTokens: 0, costUsd: "0.01" });

type Log = Awaited<ReturnType<typeof openLog>>;
/** Two ended turns, T1 with two tool calls: seqs 1..14. */
const twoTurns = (log: Log) => [
  log.ev(1, "session.status_changed", null, { from: null, to: "running" }),
  log.ev(2, "message.received", T1, received("first")),
  log.ev(3, "turn.started", T1, started),
  log.ev(4, "tool.started", T1, tool("toolu_a")),
  log.ev(5, "tool.started", T1, tool("toolu_b")),
  log.ev(6, "tool.completed", T1, done("toolu_a")),
  log.ev(7, "tool.completed", T1, done("toolu_b")),
  log.ev(8, "usage.recorded", T1, usage(100, 10)),
  log.ev(9, "turn.completed", T1, { text: "Done.", durationMs: 9 }),
  log.ev(10, "message.received", T2, received("second")),
  log.ev(11, "turn.started", T2, { ...started, model: "claude-sonnet-5" }),
  log.ev(12, "usage.recorded", T2, usage(50, 5)),
  log.ev(13, "usage.recorded", T2, usage(25, 5)),
  log.ev(14, "turn.completed", T2, { text: "Again.", durationMs: 4 }),
];

describe("the events read for Inspect", () => {
  it("answers the events of one call", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, twoTurns(log));
    const page = await log.stub.events({ callId: "toolu_b" }, member());
    if (!page.ok) throw new Error("refused");
    expect(page.events.map((e) => [e.seq, e.type])).toEqual([[5, "tool.started"], [7, "tool.completed"]]);
    expect(await log.stub.events({ callId: "toolu_none" }, member())).toMatchObject({ ok: true, events: [] });
  });

  it("pages backward from the end, a seq or a cursor, each page in seq order", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, twoTurns(log));
    const last = await log.stub.events({ before: 1_000, limit: 5 }, member());
    if (!last.ok) throw new Error("refused");
    expect(last.events.map((e) => e.seq)).toEqual([10, 11, 12, 13, 14]);
    expect(last.hasMore).toBe(true);
    expect(last.earlier).toBe(cursor.encode("e", [1, 10]));
    const prior = await log.stub.events({ before: last.earlier!, limit: 5 }, member());
    if (!prior.ok) throw new Error("refused");
    expect(prior.events.map((e) => e.seq)).toEqual([5, 6, 7, 8, 9]);
    const first = await log.stub.events({ before: prior.earlier!, limit: 5 }, member());
    if (!first.ok) throw new Error("refused");
    expect(first.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(first).toMatchObject({ hasMore: false, earlier: null });
    // With the filters: T1's tool events before seq 7.
    const tools = await log.stub.events({ before: 7, types: ["tool.*"] }, member());
    if (!tools.ok) throw new Error("refused");
    expect(tools.events.map((e) => e.seq)).toEqual([4, 5, 6]);
    expect(await log.stub.events({ before: "nope" }, member())).toEqual({ ok: false, error: "invalid_cursor" });
  });

  it("marks a missing blob as a gap, not a failed page", async () => {
    const log = await openLog();
    const store = new Map<string, string>();
    const blobs: Blobs = {
      put: async (key, json) => void store.set(key, json),
      get: async (key) => store.get(key) ?? null,
      removeAll: async () => undefined,
    };
    await log.inside((instance) => {
      instance.blobs = blobs;
    });
    await log.stub.append(log.identity, 1, [log.ev(1, "x.y", null, { n: 1 }), log.ev(2, "x.y", null, { big: "z".repeat(9_000) }), log.ev(3, "x.y", null, { n: 3 })]);
    await log.inside((instance) => instance.spilling);
    expect(store.size).toBe(1);
    store.clear();
    const page = await log.stub.events({ raw: true }, member());
    if (!page.ok) throw new Error("refused");
    expect(page.events.map((e) => e.data)).toEqual([{ n: 1 }, null, { n: 3 }]);
    expect(page.gaps).toEqual([{ seq: 2, reason: "blob_missing" }]);
    expect(page.raw).toBe(true);
    // Backward and by call are Inspect's too; a read that asks for none of them fails as it does on main.
    const back = await log.stub.events({ before: 4 }, member());
    if (!back.ok) throw new Error("refused");
    expect(back.gaps).toEqual([{ seq: 2, reason: "blob_missing" }]);
    for (const query of [{}, { after: cursor.encode("e", [1, 0]), limit: 5 }, { types: ["x.*"] }]) {
      const thrown = await log.inside((instance) => instance.events(query, member()).then(() => null, (e: unknown) => String(e)));
      expect(thrown).toMatch(/blob missing/);
    }
  });

  it("refuses a backward cursor from before the log was rewritten, and one from an epoch to come", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, twoTurns(log));
    const old = await log.stub.events({ before: 1_000, limit: 5 }, member());
    if (!old.ok) throw new Error("refused");
    expect(old.earlier).toBe(cursor.encode("e", [1, 10]));
    // Epoch 2 replaces the tail from seq 8.
    expect(await log.stub.append(log.identity, 2, [log.ev(8, "x.y", null, { n: 8 }), log.ev(9, "x.y", null, { n: 9 })])).toMatchObject({ ok: true });
    expect(await log.stub.events({ before: old.earlier! }, member())).toEqual({ ok: false, error: "reset", cursor: null });
    // Below the rewrite the events are the ones it paged.
    const below = await log.stub.events({ before: cursor.encode("e", [1, 8]), limit: 3 }, member());
    if (!below.ok) throw new Error("refused");
    expect(below.events.map((e) => e.seq)).toEqual([5, 6, 7]);
    expect(below.earlier).toBe(cursor.encode("e", [2, 5]));
    expect(await log.stub.events({ before: cursor.encode("e", [3, 4]) }, member())).toEqual({ ok: false, error: "invalid_cursor" });
  });
});

describe("the usage read", () => {
  it("sums tokens per turn and in total, with each turn's model, and no money", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, twoTurns(log));
    const r = await log.stub.usage(undefined, member());
    if (!r.ok) throw new Error("refused");
    expect(r.lastSeq).toBe(14);
    expect(r.usage.total).toEqual({ turns: 2, inputTokens: 175, outputTokens: 20, reasoningTokens: 3, cachedTokens: 6, cacheWriteTokens: 0 });
    expect(r.usage.more).toBe(false);
    expect(r.usage.turns.map((t) => [t.turnId, t.status, t.model, t.inputTokens, t.outputTokens])).toEqual([
      [T1, "completed", "claude-opus-5-5", 100, 10],
      [T2, "completed", "claude-sonnet-5", 75, 10],
    ]);
    expect(JSON.stringify(r)).not.toContain("cost");
  });

  it("answers not_found to a reader who may not read", async () => {
    const log = await openLog({ access: null });
    expect(await log.stub.usage(undefined, member())).toEqual({ ok: false, error: "not_found" });
  });
});
