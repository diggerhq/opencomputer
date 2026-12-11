// The oc-ci service's settings (work 168), from /etc/opencomputer/ci.env (the
// unit's optional EnvironmentFile), read once where the service starts.
//
// Invariants:
// - Without the enable marker (/etc/opencomputer/ci.enabled) the service does
//   not run (the unit's condition); main.ts still checks it, so a hand run
//   cannot start clones on a computer where CI is off.
// - A bad tunable is a warning and its default, never a refusal to start.
// - Paths the root helper (deploy/vm/ci-vm.sh) also derives (the CI root, the
//   staged snapshots) are read by it from the same file, never from this
//   process: the helper trusts nothing its caller says but a clone index.

import { CI_CONTROL } from '../ci-protocol.js';

export const ENABLE_MARKER = '/etc/opencomputer/ci.enabled';
/** The most clones a computer runs; the helper refuses an index at or above it (index 63 is the golden build's). */
export const MAX_SLOTS = 32;
export const RESTORE_MODES = ['ondemand', 'ondemand_no_background_fetch_pages', 'copy', 'copyonwrite'] as const;
export type RestoreMode = (typeof RESTORE_MODES)[number];

export interface CiConfig {
  /** Golden images (`golden/<name>/`) and clone overlays (`clones/<k>/`). /ci on CI's own disk (deploy/vm/ci-disk.sh sets it), else /data/ci. */
  root: string;
  /** Where golden snapshots are staged in RAM (tmpfs); clones restore from here. */
  shm: string;
  /** Slot units (one is 2 vCPU / 8 GiB). */
  slots: number;
  /** The golden image's name under `<root>/golden/`, or `current` (a symlink to it). */
  golden: string;
  restoreMode: RestoreMode;
  control: string;
  /** The host's group, given the control socket. */
  group: string;
  helper: string;
  sudo: string;
  chRemote: string;
  qemuImg: string;
  /** The guest agent's vsock port (deploy/vm/ci-golden/oc-ci-guest.py). */
  guestPort: number;
  restoreTimeoutMs: number;
  prepTimeoutMs: number;
  jobTimeoutMs: number;
  /** Per-job runner logs kept in `<root>/logs/`. */
  keepLogs: number;
}

export interface Loaded {
  config: CiConfig;
  warnings: string[];
}

function int(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number, warnings: string[]): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    warnings.push(`${name}=${raw} is not an integer of at least ${min}; using ${def}`);
    return def;
  }
  if (n > max) {
    warnings.push(`${name}=${raw} is over ${max}; using ${max}`);
    return max;
  }
  return n;
}

const str = (env: NodeJS.ProcessEnv, name: string, def: string) => env[name]?.trim() || def;

export function loadCiConfig(env: NodeJS.ProcessEnv): Loaded {
  const warnings: string[] = [];
  const golden = str(env, 'OC_CI_GOLDEN', 'current');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(golden) || golden.includes('..')) {
    throw new Error(`OC_CI_GOLDEN=${golden} is not a golden image name ([a-z0-9._-], no ..)`);
  }
  let restoreMode = str(env, 'OC_CI_RESTORE_MODE', 'ondemand') as RestoreMode;
  if (!RESTORE_MODES.includes(restoreMode)) {
    warnings.push(`OC_CI_RESTORE_MODE=${restoreMode} is not one of ${RESTORE_MODES.join(', ')}; using ondemand`);
    restoreMode = 'ondemand';
  }
  return {
    config: {
      root: str(env, 'OC_CI_ROOT', '/data/ci'),
      shm: str(env, 'OC_CI_SHM', '/dev/shm/oc-ci'),
      slots: int(env, 'OC_CI_SLOTS', 4, 1, MAX_SLOTS, warnings),
      golden,
      restoreMode,
      control: str(env, 'OC_CI_CONTROL', CI_CONTROL),
      group: str(env, 'OC_CI_GROUP', 'sp-host'),
      helper: str(env, 'OC_CI_HELPER', '/usr/local/libexec/oc-ci/oc-ci-vm'),
      sudo: str(env, 'OC_CI_SUDO', '/usr/bin/sudo'),
      chRemote: str(env, 'OC_CI_CH_REMOTE', '/usr/local/libexec/oc-ci/ch-remote'),
      qemuImg: str(env, 'OC_CI_QEMU_IMG', '/usr/bin/qemu-img'),
      guestPort: int(env, 'OC_CI_GUEST_PORT', 1024, 1, 65535, warnings),
      restoreTimeoutMs: int(env, 'OC_CI_RESTORE_TIMEOUT_SEC', 60, 5, 600, warnings) * 1000,
      prepTimeoutMs: int(env, 'OC_CI_PREP_TIMEOUT_SEC', 60, 5, 600, warnings) * 1000,
      // GitHub-hosted runners stop a job at 6 h; a self-hosted one would wait days.
      jobTimeoutMs: int(env, 'OC_CI_JOB_TIMEOUT_MIN', 360, 1, 72 * 60, warnings) * 60_000,
      keepLogs: int(env, 'OC_CI_KEEP_LOGS', 50, 0, 10_000, warnings),
    },
    warnings,
  };
}
