// A runner's API (work 084): what makes a runner the session's writer. The
// host makes a `RunnerApi` for each launch and claim of a session with a `cs_`
// id (its journal, epoch, lastSeq, an API socket next to the runner's control
// socket, a token).
//
// Invariants:
// - A runner's API socket is `<runners>/<runner id>.api.sock`; the host's own
//   session-writer listens on `<runners>/<cs_ id>.api.sock` (a `cs_` id never
//   looks like a runner's hex id). rediscover (runner-sockets.ts) skips both.
// - A runner's token is derived, never remembered: HMAC-SHA256 of its runner
//   id and session id under the host's key (`runnerTokens`). A restarted host
//   computes the token of every runner it finds again, so there is no list of
//   live runners' tokens that could differ from the runners that live
//   (2026-12-25: that list came back empty after a restart, and every kept
//   runner was unreachable until it idled out). Nothing secret comes back
//   from a runner: its control socket is in a directory its session can
//   write, and whoever connects there reads what the runner says.
// - The host's key is 32 random bytes in a 0600 file in a 0700 directory of
//   the host's own, made once and kept. A key that cannot be read or written
//   is made anew: the runners of the key before are then unreachable, and are
//   stopped as they are found (main.ts `register`), never kept.
// - The host's own session-writer has a random token (`mintToken`): it dies
//   with the host.
// - A runner reporting running subagents or uploads is not idle (workRunning).

import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SessionReport } from '../protocol.js';
import { log } from '../log.js';

/** The suffix of every API socket; rediscover skips these. */
export const API_SOCK = '.api.sock';
export const apiSocketFor = (name: string, dir: string) => path.join(dir, `${name}${API_SOCK}`);
export const mintToken = () => randomBytes(32).toString('base64url');

const KEY_BYTES = 32;

/** The token of runner `runnerId` as session `sessionId`'s writer, under the host's key in `file` (made if it is not there). */
export function runnerTokens(file: string): (runnerId: string, sessionId: string) => string {
  let key: Buffer | undefined;
  try {
    const k = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64url');
    if (k.length === KEY_BYTES) key = k;
    else log.warn(`runner token key ${file}: not a key; a new one is made, and runners of the one before are stopped as they are found`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') log.warn(`runner token key ${file} not read: ${(e as Error)?.message ?? e}; a new one is made`);
  }
  if (!key) {
    key = randomBytes(KEY_BYTES);
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.tmp`, key.toString('base64url'), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      log.warn(`runner token key ${file} not written: ${(e as Error)?.message ?? e}; the next host will not reach this one's runners and stops them`);
    }
  }
  const k = key;
  return (runnerId, sessionId) => createHmac('sha256', k).update(`${runnerId}\0${sessionId}`).digest('base64url');
}

/**
 * Whether a runner reports running subagents or file uploads, which keep it from idle exit
 * (background ones outlive their turn; design 022 5.1). An older runner (absent) has none.
 */
export function workRunning(report: SessionReport | undefined): boolean {
  return (report?.subagents ?? 0) + (report?.uploads ?? 0) > 0;
}
