// CI runners on the computer (work 168 PR 4): the gateway ⇄ host frames. The
// platform's CI queue routes a GitHub Actions job to this computer; the host
// passes it to oc-ci (ci-protocol.ts) and answers. Protocol 7; the gateway
// sends these only to a host that said 7 or more in its hello, and a host at 6
// ignores them (unknown `t`).
//
// Invariants:
// - Every request carries an `id`; the host answers each with one `ci-result`
//   of the same id, `ok: false` with oc-ci's `code` when refused or unreachable.
// - A JIT config goes to oc-ci and nowhere else: never in a log or an answer.
// - `ci-marker` is the platform's word on whether CI is on here (the
//   organization is on Max and turned CI on); the host hands it to root
//   (deploy/vm/ci-runner.sh `apply`), which sets or removes the marker.

import type { CiErrorCode, CiSize, CiStatus } from './ci-protocol.js';

/** The first protocol with the CI frames. */
export const CI_PROTOCOL = 7;

export type GatewayToHostCi =
  /** Run job `jobId` with this JIT config; with `reject`, fail it with that reason before its first step. */
  | { t: 'ci-assign'; id: string; jobId: string; size: CiSize; jitConfig: string; reject?: string }
  | { t: 'ci-status'; id: string }
  /** Take no new job; with `cancel`, stop the running ones. */
  | { t: 'ci-drain'; id: string; cancel?: boolean }
  | { t: 'ci-marker'; enabled: boolean };

export type HostToGatewayCi = {
  t: 'ci-result';
  id: string;
  ok: boolean;
  /** oc-ci's refusal, or `unavailable` when it is not reachable (CI off here). */
  code?: CiErrorCode;
  error?: string;
  /** A `ci-assign`'s clone index. */
  index?: number;
  /** A `ci-status`'s answer. */
  status?: CiStatus;
  /** A `ci-drain`'s: whether every clone was gone in time. */
  drained?: boolean;
};
