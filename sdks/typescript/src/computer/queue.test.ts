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
