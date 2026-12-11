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
}

export interface CiStatus {
  ready: boolean;
  /** Why not, when not. */
  reason?: string;
  draining: boolean;
  slots: number;
  freeSlots: number;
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
  | { op: 'assign'; jobId: string; size: CiSize; jitConfig: string }
  | { op: 'drain'; timeoutSec?: number; cancel?: boolean };

export type CiErrorCode = 'unavailable' | 'full' | 'draining' | 'duplicate' | 'bad-request' | 'unsupported-size';

export type CiResponse = ({ ok: true } & Record<string, unknown>) | { ok: false; error: string; code?: CiErrorCode };

export const JOB_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** GitHub's encoded JIT config is a few KiB; this is far above it. */
export const MAX_JIT_CONFIG = 64 * 1024;

/** One request to the oc-ci control socket. */
export const askCi = (req: CiRequest, socket = CI_CONTROL, timeoutMs = 30_000) =>
  askLine(socket, req, timeoutMs) as Promise<CiResponse>;
