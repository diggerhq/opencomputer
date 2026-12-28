// A start that failed on a timeout is tried again, within the gateway's wait.
//
// Right after a deploy the host is busy: the new release stops the old one's
// runners and every active session cold-starts on its next delivery. A start's
// first command, the workspace's `mkdir` as the runners' user (sandbox/workspace.ts),
// then ran past its 10 s bound, and the message came back "Not sent" (2026-12-24).
// A command that ran past its bound (PodmanError.timedOut) says the host was
// slow, not that the start cannot work, so it is tried again after a pause; any
// other failure is final at once, as before. Starts are safe to repeat.
//
// The gateway waits HOST_CALL_HELD_TIMEOUT_MS (40 s, managed-agents session-drain.ts)
// for the answer; no retry begins past `budgetMs` (25 s) after the first try, so
// one more bounded try (10 s, plus timeout(1)'s kill-after) still answers in time.

import { log } from '../log.js';

export const START_RETRY_BUDGET_MS = 25_000;
export const START_RETRY_DELAYS_MS = [1_000, 3_000, 5_000];

/** A failure that says the host was slow: a bounded command that ran past its timeout. */
export const timedOut = (e: unknown): boolean => (e as { timedOut?: unknown } | null)?.timedOut === true;

/** `start()`, tried again after a timeout while within `budgetMs` of the first try. */
export async function startRetrying<T>(
  start: () => Promise<T>,
  what: string,
  o: { budgetMs?: number; delaysMs?: number[]; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const { budgetMs = START_RETRY_BUDGET_MS, delaysMs = START_RETRY_DELAYS_MS, now = Date.now } = o;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await start();
    } catch (e) {
      const delay = delaysMs[Math.min(attempt, delaysMs.length - 1)] ?? 0;
      if (!timedOut(e) || now() + delay - t0 > budgetMs) throw e;
      log.warn(`start of ${what} timed out (${(e as Error).message}); trying again in ${delay} ms`);
      await sleep(delay);
    }
  }
}
