// A sent file into the attachments' store (design 022 5.1, work 126's calls):
// the row under the attachment's id, naming the event that shared it; the
// bytes straight to the store by the signed URL; complete. No bytes pass
// through our API. The bytes are the copy under `.sent/`, read as a stream.
//
// Invariants:
// - every shared file ends with a row a client can read: after three failed
//   tries, at a refusal no retry can change (a limit, a bad request), or when
//   the copy is gone, the row is failed with the reason (`POST …/fail`). When
//   even that call does not land (the API is down), the outcome says so, and
//   the caller keeps the copy for the next start's re-drive;
// - a retry is idempotent by the id: the store's PUT answers the same row, with
//   a new URL while it is `uploading`. Once the bytes landed, a retry tries
//   `complete` first; otherwise it starts from the first byte (an upload is one
//   signed PUT of the whole file);
// - the session's key goes only to the API (cloud.ts); the signed URL is
//   fetched with the headers the store gave and no credential;
// - a person's Slack file (`external`, slack-files.ts) is created with its
//   author, `external` and Slack ids; a 403 for one (the organization's
//   `slackFiles: 'link'`) makes no row, failed or not.

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { log } from '../log.js';
import { CloudError, type CloudApi } from './cloud.js';
import type { SentMeta } from './sent-copy.js';

export const STORE_TRIES = 3;
const BACKOFF_MS = [1_000, 4_000];
/** `fail`'s tries: it matters most when the API is struggling. */
const FAIL_BACKOFF_MS = [1_000, 4_000];
const REASON_MAX = 200;

/** How the store's upload ended, with each round trip's time for the meter. */
export type StoreOutcome =
  | { ok: true; ms: { create: number; bytes: number; complete: number } }
  | {
      ok: false;
      reason: string;
      /** The store refused the row at a limit: the answer says which. */
      quota?: string;
      /** Nothing left to try (failRow): false when `fail` did not land for a reason a later try could change, and the copy is still needed. */
      rowFailed: boolean;
    };

type Sleep = (ms: number) => Promise<void>;
const nap: Sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms));
export const enc = encodeURIComponent;
const since = (t: number) => Math.round(performance.now() - t);
/** The service does not have the route yet: a deploy may start this runner before the service that has it. A missing file or session has its own code. */
const noRoute = (e: CloudError) => e.status === 404 && e.code === 'not_found';
/**
 * A refusal another try cannot change: the request itself, who may. A 429 is busy (`queue_full`, a rate limit), so it
 * is tried again; `attachment_quota`, the one final 429, is handled before this.
 */
const final = (e: unknown) => e instanceof CloudError && !noRoute(e) && e.status >= 400 && e.status < 500 && ![408, 409, 429].includes(e.status);

/** One try: row, bytes, complete (or `complete` first when `at.bytesDone`). Throws why it did not land. */
async function once(api: CloudApi, sessionId: string, m: SentMeta, copy: string, put: typeof fetch, at: { bytesDone: boolean; created?: boolean }): Promise<StoreOutcome & { ok: true }> {
  const route = `/attachments/${enc(m.attachmentId)}`;
  let t = performance.now();
  if (at.bytesDone) {
    const done = await api.call('POST', `${route}/complete`).then(
      () => true,
      () => false,
    );
    if (done) return { ok: true, ms: { create: 0, bytes: 0, complete: since(t) } };
    at.bytesDone = false;
    t = performance.now();
  }
  const person = m.external ? { author: m.author ?? null, external: m.external, ...(m.slack ? { slack: m.slack } : {}) } : {};
  const made = await api.call('PUT', route, { body: { sessionId, name: m.name, mimetype: m.mimetype, bytes: m.bytes, eventId: m.eventId, turnId: m.turnId, ...person } });
  at.created = true;
  const create = since(t);
  // The creator's PUT of a `failed` row reopens it as `uploading`, and a `deleted` one is refused (`create` in the
  // store's attachments.ts), so the PUT answers `uploading`, or `ready`/`attached` when the bytes landed already.
  if (made?.attachment?.state !== 'uploading') return { ok: true, ms: { create, bytes: 0, complete: 0 } }; // stored already
  const up = made.upload as { url: string; method: string; headers?: Record<string, string> };
  t = performance.now();
  const r = await put(up.url, {
    method: up.method || 'PUT',
    headers: { ...up.headers, 'content-length': String(m.bytes) },
    body: Readable.toWeb(createReadStream(copy)) as ReadableStream,
    duplex: 'half',
    signal: AbortSignal.timeout(30_000 + Math.ceil(m.bytes / 100)), // ~100 KB/s floor, as Slack's upload
  } as RequestInit);
  if (!r.ok) throw new Error(`the store refused the bytes: HTTP ${r.status}`);
  at.bytesDone = true;
  const bytes = since(t);
  t = performance.now();
  await api.call('POST', `${route}/complete`);
  return { ok: true, ms: { create, bytes, complete: since(t) } };
}

const why = (e: any): string => String(e?.message ?? e).slice(0, REASON_MAX);

/**
 * The row failed with `reason` (the call is allowed over a limit), up to three tries with a backoff. Resolves what is
 * left: `failed` when the row is failed, or `fail` was refused for good (403: a key without the scope; 404: no such
 * session), when keeping the copy would only grow `.sent/`; `settled` when the store answers the row is not
 * uploading (409: ready or attached), so the file is not to be reported unstored; `deleted` when the 409 names a row
 * a person removed while it uploaded; false only when every try
 * failed in a way a later try could change (network, 5xx, 429, a service without the route), and the copy is still needed.
 */
export type FailOutcome = 'failed' | 'settled' | 'deleted' | false;
export async function failRow(api: CloudApi, sessionId: string, m: SentMeta, reason: string, sleep: Sleep = nap): Promise<FailOutcome> {
  const body = { sessionId, reason: reason.slice(0, REASON_MAX), name: m.name, mimetype: m.mimetype, bytes: m.bytes, eventId: m.eventId, turnId: m.turnId };
  const route = `/attachments/${enc(m.attachmentId)}/fail`;
  for (let i = 0; ; i++) {
    try {
      await api.call('POST', route, { body });
      return 'failed';
    } catch (e) {
      if (e instanceof CloudError && e.status === 409) return e.body?.error?.state === 'deleted' ? 'deleted' : 'settled';
      if (final(e)) {
        log.warn(`send_file: ${m.attachmentId}: the store refused to fail the row (${why(e)}); the copy is dropped`);
        return 'failed';
      }
      if (i >= FAIL_BACKOFF_MS.length) return false;
      await sleep(FAIL_BACKOFF_MS[i]);
    }
  }
}

/** Which limit a quota refusal names, from its body (`error.limit`), as the answer says it. */
const quotaOf = (e: CloudError) => (e.body?.error?.limit === 'organization' ? "this organization's 20 GiB is used" : "this session's 5 GiB is used");

/** A failed upload's outcome, by what `fail` found: a row already stored (409, the last try's bytes landed) is no failure. */
const failed = (f: FailOutcome, reason: string, quota?: string): StoreOutcome =>
  f === 'settled'
    ? { ok: true, ms: { create: 0, bytes: 0, complete: 0 } }
    : { ok: false, reason: f === 'deleted' ? 'the file was removed' : reason, ...(quota && { quota }), rowFailed: !!f };

/**
 * The file into the store, up to three tries; a failure fails the row. `created`: the row is known to exist already (a
 * re-drive), so a person's file whose create fails again is still failed. Never throws.
 */
export async function uploadToStore(api: CloudApi, sessionId: string, m: SentMeta, copy: string, o: { fetch?: typeof fetch; sleep?: Sleep; created?: boolean } = {}): Promise<StoreOutcome> {
  const sleep = o.sleep ?? nap;
  const at: { bytesDone: boolean; created?: boolean } = { bytesDone: false, created: o.created };
  // A person's Slack file whose row was never made stays without one (the chip stays the link, as under `slackFiles:
  // link`, which a create that never got an answer cannot tell from `copy`): `fail` would make a row with no `external`.
  const fail = (reason: string): Promise<FailOutcome> => (m.external && !at.created ? Promise.resolve('failed') : failRow(api, sessionId, m, reason, sleep));
  let reason = '';
  for (let i = 0; i < STORE_TRIES; i++) {
    if (!(await stat(copy).catch(() => undefined))) {
      reason = 'the copy of the file to upload is gone';
      break;
    }
    try {
      return await once(api, sessionId, m, copy, o.fetch ?? fetch, at);
    } catch (e) {
      reason = why(e);
      if (e instanceof CloudError && e.code === 'attachment_quota') {
        return failed(await fail(reason), reason, quotaOf(e));
      }
      // A person's Slack file the organization keeps in Slack (`slackFiles: 'link'`): no row, the app keeps the link.
      if (m.external && e instanceof CloudError && e.status === 403 && e.reason === 'slack_files_link') return { ok: false, reason, rowFailed: true };
      if (final(e)) break;
      if (i < STORE_TRIES - 1) await sleep(BACKOFF_MS[i] ?? 4_000);
    }
  }
  return failed(await fail(reason), reason);
}
