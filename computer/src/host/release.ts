// What a host does about releases other than its own (work 118, section 43.1).
//
// - The gateway closes a host that speaks an older protocol with 4426 ("upgrade
//   required"). The host then asks for its self-update at once instead of
//   waiting for the timer: it creates `<run>/update-now`, which
//   slack-presence-self-update.path (deploy/vm/self-update.sh) watches. Asking
//   again is harmless: the update does nothing until a newer release is
//   published, and the link's backoff paces the asking.
// - A gateway whose `welcome` says another protocol than this release's
//   (work 118: one number, both sides) is not spoken to: the host asks for the
//   self-update the same way and drops the link, which dials again with backoff.
// - A runner of another release speaks that release's frames. A host stops
//   such a runner when it starts: a turn in flight ends interrupted, its
//   journal is kept, and the session cold-starts on this release at its next
//   delivery. Unless the two releases speak the same frames: a runner whose
//   `runnerWire` (the hash of the files that define them, `runnerWire()`) is
//   this host's is kept, its turn runs to its end, and it is asked to exit
//   once idle for `OLD_RELEASE_IDLE_MS` and a jitter (main.ts), so a deploy
//   neither interrupts turns nor cold-starts every session at once
//   (2026-12-24: three deploys in seven minutes did both, three times).
//   Each host start reports what it did as `host.release_runners` (kept,
//   stopped, wire); a deploy that touched none of the wire's files keeps all.
//
// Invariant: the host never updates itself; it only leaves the request, and
// root's unit decides (a host that is not a backend-made computer has no unit
// and nothing happens).

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SessionReport } from '../protocol.js';
import { log } from '../log.js';

/** The close code of a gateway that no longer speaks this host's protocol. */
export const UPGRADE_REQUIRED = 4426;
/** The file whose existence starts the self-update (self-update.sh removes it as it starts). */
export const UPDATE_NOW = 'update-now';

/** Ask for the self-update (`why` is logged). */
export function requestUpdate(run: string, why: string, write: (file: string) => void = (f) => writeFileSync(f, '')) {
  try {
    write(path.join(run, UPDATE_NOW));
    log.warn(`${why}: self-update requested`);
  } catch (e) {
    log.warn(`${why}: self-update not requested: ${(e as Error)?.message ?? e}`);
  }
}

/** On a gateway close: ask for the self-update when the code says this release is too old. True when asked. */
export function updateOnClose(code: number, run: string, write?: (file: string) => void): boolean {
  if (code !== UPGRADE_REQUIRED) return false;
  requestUpdate(run, 'the gateway asks for a newer release (4426)', write);
  return true;
}

/**
 * On `welcome`: a gateway whose protocol this release does not speak (below `min`, or above `own`) is not
 * spoken to; ask for the self-update. True when it is one. From `min` to `own` the two are compatible
 * (protocol.ts: 7 only adds the CI frames, which the gateway sends to a host at 7).
 */
export function updateOnWelcome(protocol: number, own: number, run: string, write?: (file: string) => void, min = own): boolean {
  if (protocol >= min && protocol <= own) return false;
  requestUpdate(run, `the gateway speaks protocol ${protocol}, this release ${min === own ? own : `${min} to ${own}`}`, write);
  return true;
}

/** The runners found at start that another release started (one that reports no version included). */
export const ofAnotherRelease = <R extends { report?: Pick<SessionReport, 'runnerVersion'> }>(runners: Iterable<R>, version: string): R[] =>
  [...runners].filter((r) => r.report?.runnerVersion !== version);

/** A runner of another release that speaks this one's frames: kept (see the top). No wire on either side: never. */
export const speaksThisRelease = (r: { report?: Pick<SessionReport, 'runnerWire'> }, wire: string | undefined): boolean =>
  !!wire && r.report?.runnerWire === wire;

/**
 * How long a kept runner of another release may be idle before it is asked to exit, and the most added to spread them out.
 * A host with SP_OLD_RELEASE_IDLE_MS (host-config.ts) uses that instead, without the jitter: 0 on a computer whose people
 * want the new release at their next message, at the price of a cold start then (work 214, section 5).
 */
export const OLD_RELEASE_IDLE_MS = 10 * 60_000;
export const OLD_RELEASE_JITTER_MS = 10 * 60_000;

/** The files that define what host and runner say to each other: any change to them, and runners of the release before are stopped. */
const WIRE_FILE = /^(protocol(-[a-z]+)?|ipc)\.ts$/;

/**
 * The hash of this release's host-runner frames: `src/protocol*.ts` and `src/ipc.ts` of `root`, in name order.
 * Undefined when they cannot be read, and then no runner of another release is kept.
 */
export function runnerWire(root: string): string | undefined {
  try {
    const dir = path.join(root, 'src');
    const files = readdirSync(dir).filter((f) => WIRE_FILE.test(f)).sort();
    if (!files.includes('protocol.ts')) return undefined;
    const h = createHash('sha256');
    for (const f of files) h.update(`${f}\0`).update(readFileSync(path.join(dir, f))).update('\0');
    return h.digest('hex').slice(0, 16);
  } catch {
    return undefined;
  }
}
