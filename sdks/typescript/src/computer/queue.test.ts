import { expect, it } from "vitest";
import type { Attachments } from "./attachments.js";
import type { ClientOptions } from "./client-interface.js";
import { createCtx } from "./ctx.js";
import { memoryStorage } from "./memory-storage.js";
import { createQueue, type FeedView } from "./queue.js";

// A page being left is refused the lock at once, every time: asking again without a pause kept
// Safari from ever leaving it.
it("a refused lock is asked for again only after a wait", async () => {
  let asked = 0;
  const waits: (() => void)[] = [];
  const o = {
    storage: memoryStorage(),
    setTimeout: (fn: () => void) => waits.push(fn),
    clearTimeout: () => {},
    // Past ten it never answers, so that a queue that does not wait fails here instead of hanging.
    lock: () => (++asked > 10 ? new Promise<void>(() => {}) : Promise.reject(new Error("InvalidStateError"))),
  } as unknown as ClientOptions;
  const queue = createQueue(createCtx(o), { active: () => false } as FeedView, {} as Attachments);
  queue.load([]);
  queue.add({ kind: "interrupt", sessionId: "cs_1" });
  await new Promise((r) => setTimeout(r, 10));
  expect(asked).toBe(1);
  waits.splice(0).forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 10));
  expect(asked).toBe(2);
});

// Spec 40.2: a turn is answered once the server has stored it; it stays pending, marked `stored`,
// until the machine has it.
it("a turn asks to be answered once stored, and is marked stored until its message is seen", async () => {
  const sent: RequestInit[] = [];
  const o = {
    storage: memoryStorage(),
    fetch: async (_path: string, init: RequestInit) => (sent.push(init), new Response(JSON.stringify({ accepted: true, id: "tn_1" }), { status: 202 })),
  } as unknown as ClientOptions;
  const row = { kind: "session", id: "cs_1", version: 1, inbox: [{ id: "tn_1" }] };
  const feed = { active: () => true, version: () => 1, row: () => row, catchUp: () => {} } as unknown as FeedView;
  const queue = createQueue(createCtx(o), feed, {} as Attachments);
  queue.load([]);
  const { settled } = queue.add({ kind: "turn", sessionId: "cs_1", turnId: "tn_1", input: "hi" });
  await settled;
  expect((sent[0]!.headers as Record<string, string>).Prefer).toBe("respond-async");
  expect(queue.pending.get()).toMatchObject([{ kind: "turn", turnId: "tn_1", stored: true }]);
  queue.onEvents("cs_1", [{ type: "message.received", turnId: "tn_1" } as never])();
  expect(queue.pending.get()).toEqual([]);
});

it("a row from before the session took the turn does not end it; one of its 202's revision does", async () => {
  const o = { storage: memoryStorage(), fetch: async () => new Response(JSON.stringify({ accepted: true, id: "tn_1", revision: 7 }), { status: 202 }) } as unknown as ClientOptions;
  const at = (version: number, revision: number) => ({ kind: "session", id: "cs_1", version, revision, inbox: [] });
  let version = 1;
  // The row moves while the request is out, as a running agent's does.
  const feed = { active: () => true, version: () => 1, row: () => at(version++, 5), catchUp: () => {} } as unknown as FeedView;
  const queue = createQueue(createCtx(o), feed, {} as Attachments);
  queue.load([]);
  await queue.add({ kind: "turn", sessionId: "cs_1", turnId: "tn_1", input: "hi" }).settled;
  const frame = (row: unknown) => queue.onFeed({ rows: [row], gone: [], version: 1 } as never)();
  frame(at(8, 6));
  expect(queue.pending.get()).toMatchObject([{ turnId: "tn_1", stored: true }]);
  // Delivered before any row showed it in the inbox.
  frame(at(9, 8));
  expect(queue.pending.get()).toEqual([]);
});
