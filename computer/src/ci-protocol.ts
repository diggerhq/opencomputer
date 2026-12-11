// CI runners on the computer (work 168): the line protocol between the host
// agent and the oc-ci service (src/ci/, its own systemd unit and user). The
// only thing those two processes share. The host does not call it yet; the
// router (work 168 PR 4) will, from the gateway's `ci.assign`.
//
// One JSON line in, one JSON line out, one request per connection, on
// `/run/oc-ci/control.sock` (0660, group sp-host).
//
// Invariants:
// - A size is a slot count: one slot is 2 vCPU / 8 GiB (`ubuntu-latest` for a
//   private repository), and the labels' larger sizes take 2 and 4.
// - A JIT config is a one-job runner credential. It goes into the clone and
//   nowhere else: never logged, never in a status answer.
// - `jobId` is the asker's name for the job (GitHub's job id in PR 4); one live
//   clone per jobId, and a repeated assign of a live job is refused.
// - A reject (`assign` with `reject`, work 168 PR 4) runs the job's runner with
//   a job-started hook that prints the reason and exits 1, so GitHub fails the
//   job before any of its steps. It takes no slot units: its clone has an index
//   of its own (REJECT_INDEX_BASE and up, at most MAX_REJECTS at once).
// - Slots: `guaranteedSlots` units always start a job; beyond them, up to
//   `burstSlots` in all, a job starts only while ci.slice has
//   `burstMinFreeMiB` free (refused `no-memory` otherwise), so the asker
//   (the router) sends it elsewhere.

import { askLine } from './offload-protocol.js';

export const CI_CONTROL = '/run/oc-ci/control.sock';

export const CI_SIZES = {
  '2x8': { cpus: 2, memoryMiB: 8192, slots: 1 },
  '4x16': { cpus: 4, memoryMiB: 16384, slots: 2 },
  '8x32': { cpus: 8, memoryMiB: 32768, slots: 4 },
} as const;
export type CiSize = keyof typeof CI_SIZES;
export const isCiSize = (s: unknown): s is CiSize => typeof s === 'string' && Object.hasOwn(CI_SIZES, s);

/** A clone's life: restoring → prepping → running → tearing-down → done | failed. */
export type CloneState = 'restoring' | 'prepping' | 'running' | 'tearing-down' | 'done' | 'failed';

export interface CloneView {
  jobId: string;
  size: CiSize;
  /** The clone's index: its network namespace, veth and directory. */
  index: number;
  /** Admitted beyond the guaranteed slots, on free memory. */
  burst: boolean;
  state: CloneState;
  assignedAt: number;
  /** Restore to guest agent answering, ms. */
  restoreMs?: number;
  /** When the runner started (`run.sh --jitconfig`). */
  runningAt?: number;
  endedAt?: number;
  /** run.sh's exit code. */
  exitCode?: number;
  error?: string;
  /** A reject clone (no slot units; its job fails with the reason). */
  reject?: true;
}

export interface CiStatus {
  ready: boolean;
  /** Why not, when not. */
  reason?: string;
  draining: boolean;
  /** Slot units that always start a job. */
  guaranteedSlots: number;
  /** All slot units, guaranteed and burst. */
  burstSlots: number;
  usedSlots: number;
  /** Units in use beyond the guaranteed ones. */
  burstUsed: number;
  /** Guaranteed units free: a job of that many units starts, no question. */
  freeSlots: number;
  /** Units beyond those a job could start in right now, the slice's memory allowing; 0 when it does not. */
  burstFreeSlots: number;
  /** ci.slice's memory, MiB (memory.ts); absent when unreadable (then no burst). */
  memory?: { maxMiB: number; currentMiB: number; anonMiB: number; fileMiB: number; shmemMiB: number; freeMiB: number };
  /** What a burst job needs free: the threshold plus a reserve per clone still starting, MiB. */
  burstNeedMiB: number;
  /** The sizes this computer serves now (its golden image's, and larger ones by hotplug). */
  sizes: CiSize[];
  golden?: string;
  clones: CloneView[];
  /** The last few finished jobs, newest first. */
  recent: CloneView[];
}

export type CiRequest =
  | { op: 'health' }
  | { op: 'status' }
  | { op: 'assign'; jobId: string; size: CiSize; jitConfig: string; reject?: string }
  | { op: 'drain'; timeoutSec?: number; cancel?: boolean };

export type CiErrorCode = 'unavailable' | 'full' | 'no-memory' | 'draining' | 'duplicate' | 'bad-request' | 'unsupported-size';

export type CiResponse = ({ ok: true } & Record<string, unknown>) | { ok: false; error: string; code?: CiErrorCode };

export const JOB_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** GitHub's encoded JIT config is a few KiB; this is far above it. */
export const MAX_JIT_CONFIG = 64 * 1024;
/** A reject's reason: printable text, a few lines with a link. */
export const MAX_REJECT_MESSAGE = 2000;
export const isRejectMessage = (s: unknown): s is string =>
  typeof s === 'string' &&
  s.trim().length > 0 &&
  s.length <= MAX_REJECT_MESSAGE &&
  [...s].every((c) => c === '\n' || c === '\t' || (c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) !== 0x7f));
/** Reject clones' indexes: REJECT_INDEX_BASE .. REJECT_INDEX_BASE + MAX_REJECTS - 1, above any slot's. */
export const REJECT_INDEX_BASE = 48;
export const MAX_REJECTS = 4;

/** One request to the oc-ci control socket. */
export const askCi = (req: CiRequest, socket = CI_CONTROL, timeoutMs = 30_000) =>
  askLine(socket, req, timeoutMs) as Promise<CiResponse>;
