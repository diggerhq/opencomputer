// The commands the oc-ci service runs (work 168), built here and nowhere else,
// so a test can read every one. Pure: nothing runs here (exec.ts runs them).
//
// What runs as whom:
// - root, through `sudo -n` and the one sudoers entry for the helper
//   (deploy/vm/ci-vm.sh, installed as /usr/local/libexec/oc-ci/oc-ci-vm):
//   network namespaces, veths and the VM's transient unit. The helper takes a
//   clone index and, for `start`, a golden name, a size and a restore mode,
//   and derives every path itself.
// - oc-ci, directly: qemu-img for the overlay, ch-remote on the clone's API
//   socket (owned by oc-ci: the VMM runs as oc-ci).
//
// A clone's directory `<root>/clones/<k>/` is bind-mounted at /run/oc-ci-vm in
// its VM's unit (the path the golden snapshot was taken with), so the VMM's
// API socket, vsock socket and disk are found here under their golden names.

import path from 'node:path';
import type { CiConfig, RestoreMode } from './config.js';

export interface Command {
  cmd: string;
  args: string[];
}

/** Where the VMM sees its clone's files (fixed in the golden snapshot's config.json). */
export const VM_VIEW = '/run/oc-ci-vm';

export interface ClonePaths {
  dir: string;
  disk: string;
  api: string;
  vsock: string;
  serial: string;
  log: string;
}

export const cloneDir = (root: string, index: number) => path.join(root, 'clones', String(index));

export function clonePaths(root: string, index: number): ClonePaths {
  const dir = cloneDir(root, index);
  return {
    dir,
    disk: path.join(dir, 'disk.qcow2'),
    api: path.join(dir, 'api.sock'),
    vsock: path.join(dir, 'vsock.sock'),
    serial: path.join(dir, 'serial.log'),
    log: path.join(dir, 'runner.log'),
  };
}

const helper = (c: CiConfig, ...args: string[]): Command => ({ cmd: c.sudo, args: ['-n', c.helper, ...args] });

export const netUp = (c: CiConfig, index: number) => helper(c, 'net-up', String(index));
export const netDown = (c: CiConfig, index: number) => helper(c, 'net-down', String(index));
export const stopVm = (c: CiConfig, index: number) => helper(c, 'stop', String(index));
/** Every clone's unit and namespace, whatever its index: the reaper's at start. */
export const reapAll = (c: CiConfig) => helper(c, 'reap');

/** Restore `golden` (staged in the helper's shm dir) as clone `index`, in a unit capped at `memoryMiB` plus the VMM's own. */
export function startVm(c: CiConfig, index: number, golden: string, memoryMiB: number, mode: RestoreMode): Command {
  return helper(c, 'start', String(index), golden, String(memoryMiB), mode);
}

/** The clone's disk: a qcow2 overlay on the golden's frozen disk, discarded with the clone. */
export function createOverlay(c: CiConfig, backing: string, disk: string): Command {
  return { cmd: c.qemuImg, args: ['create', '-q', '-f', 'qcow2', '-F', 'qcow2', '-b', backing, disk] };
}

/** Grow a restored clone to its job's size (a golden booted with hotplug room). */
export function resize(c: CiConfig, api: string, cpus: number, memoryMiB: number): Command {
  return { cmd: c.chRemote, args: ['--api-socket', api, 'resize', '--cpus', String(cpus), '--memory', `${memoryMiB}M`] };
}

/** The units and namespaces that exist, for the reaper. Unprivileged. */
export const listUnits: Command = {
  cmd: 'systemctl',
  args: ['list-units', '--all', '--plain', '--no-legend', '--no-pager', '--type=service', 'oc-ci-vm-*'],
};
export const listNetns: Command = { cmd: 'ip', args: ['netns', 'list'] };
/** A VMM of ours outside any unit (the helper starts every one in a unit). */
export const killStrayVmms: Command = { cmd: 'pkill', args: ['-KILL', '-u', 'oc-ci', '-x', 'cloud-hypervisor'] };

/** Clone indexes named in `systemctl list-units` output (`oc-ci-vm-3.service loaded active running ...`). */
export function parseUnits(out: string): number[] {
  return [...out.matchAll(/^\s*oc-ci-vm-(\d+)\.service\b/gm)].map((m) => Number(m[1]));
}

/** Clone indexes named in `ip netns list` output (`oc-ci-3 (id: 0)`). */
export function parseNetns(out: string): number[] {
  return [...out.matchAll(/^oc-ci-(\d+)\b/gm)].map((m) => Number(m[1]));
}
