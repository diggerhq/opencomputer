// The uploads of a shared file (design 022 5.1, step 3 and 4): Slack's and the
// store's, both reading the copy under `.sent/`, and the answer the agent gets.
//
// Invariants:
// - failure is per surface: the store being down does not stop Slack's upload,
//   and the reverse; each surface's outcome is one clause of the answer;
// - up to 16 MB both start together and the answer waits for the primary
//   surface; above it the primary goes first, the other after it, and the
//   answer waits for the primary at most 5 s. An upload not settled by then is
//   "uploading", and a later failure is told to the agent in one line with its
//   next input;
// - the copy is dropped once every upload has settled and the store's row is
//   readable or failed, so nothing will read it again; a row left unsettled
//   (`keepCopy`) keeps it for the next start's re-drive;
// - with no surface at all the answer is a failure: nobody would see the file.

import { fmtBytes } from './format.js';
import { dropCopy } from './sent-copy.js';
import type { StoreOutcome } from './store-upload.js';

/** Up to this size both uploads run side by side (022 X2: a phone photo stays on the fast path). */
export const SIDE_BY_SIDE_BYTES = 16 * 1024 * 1024;
/** Above it, how long the answer waits for the primary upload. */
export const ANSWER_WAIT_MS = 5_000;
/** The largest file Slack takes. */
export const SLACK_MAX_BYTES = 1_000_000_000;

/** One surface's upload: its name in the answer and what it does. */
export interface SurfaceUpload {
  name: 'Slack' | 'App';
  run(): Promise<string>; // the clause: "shown", "uploading", or why not; throws: could not
}

const SLACK_HINTS: Record<string, string> = { missing_scope: 'the Slack app needs the files:write scope; reinstall it' };

/** Slack's clause from its upload, or the note posted in place of a file Slack does not take (`link`: whether it links to the app). */
export async function slackClause(bytes: number, upload: () => Promise<void>, link: () => Promise<boolean>): Promise<string> {
  if (bytes > SLACK_MAX_BYTES) {
    const linked = await link();
    return `too large for Slack (${fmtBytes(bytes)}); ${linked ? 'a link to the app was posted instead' : 'a note saying so was posted, with no link to the app'}`;
  }
  try {
    await upload();
    return 'shown';
  } catch (e: any) {
    const code = e?.data?.error ?? e?.message ?? String(e);
    throw new Error(`not posted (${code}${SLACK_HINTS[code] ? `; ${SLACK_HINTS[code]}` : ''})`);
  }
}

/** The store's clause from its outcome. */
export function storeClause(o: StoreOutcome): string {
  if (o.ok) return 'shown';
  throw new Error(o.quota ? `not stored, ${o.quota}` : `not stored (${o.reason})`);
}

interface Settled {
  ok: boolean;
  clause: string;
  ms: number;
}

export interface Delivery {
  /** The answer's clauses, in the order of `surfaces`; `ok` when any surface shows the file or is still uploading (none: not ok). */
  answer: { ok: boolean; clauses: string[] };
  /** Every upload settled; with each one's outcome. */
  done: Promise<Settled[]>;
}

/**
 * Runs `surfaces` (the primary first) for a file of `bytes` from `copy`. `late` hears an upload that fails after the
 * answer. Resolves with the answer at the time 022 gives; `done` when everything settled and the copy is dropped.
 */
export async function deliver(
  surfaces: SurfaceUpload[],
  bytes: number,
  copy: string,
  late: (clause: string) => void,
  o: { waitMs?: number; /** Asked once all settled: the copy is still needed (the store's row is not settled). */ keepCopy?: () => boolean } = {},
): Promise<Delivery> {
  const t0 = performance.now();
  const settled: (Settled | undefined)[] = surfaces.map(() => undefined);
  let answered = false;
  const start = (i: number) =>
    surfaces[i]
      .run()
      .then((clause) => ({ ok: true, clause, ms: Math.round(performance.now() - t0) }))
      .catch((e: any) => ({ ok: false, clause: String(e?.message ?? e), ms: Math.round(performance.now() - t0) }))
      .then((s) => {
        settled[i] = s;
        if (answered && !s.ok) late(`${surfaces[i].name}: ${s.clause}`);
        return s;
      });
  const runs: Promise<Settled>[] = [];
  if (bytes <= SIDE_BY_SIDE_BYTES) runs.push(...surfaces.map((_, i) => start(i)));
  else if (surfaces.length) {
    const first = start(0);
    runs.push(first, ...surfaces.slice(1).map((_, i) => first.then(() => start(i + 1))));
  }
  if (runs.length) {
    const wait = bytes <= SIDE_BY_SIDE_BYTES ? undefined : o.waitMs ?? ANSWER_WAIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([runs[0], ...(wait === undefined ? [] : [new Promise<void>((r) => (timer = setTimeout(r, wait)))])]);
    clearTimeout(timer);
  }
  answered = true;
  const clauses = surfaces.map((s, i) => `${s.name}: ${settled[i]?.clause ?? 'uploading'}`);
  const ok = settled.some((s) => !s || s.ok);
  const done = Promise.all(runs).finally(() => (o.keepCopy?.() ? undefined : dropCopy(copy)));
  return { answer: { ok, clauses }, done };
}
