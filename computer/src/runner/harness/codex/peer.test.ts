// The kernel-attested peer check against a fake /proc and cgroup tree.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attest, type Roots } from './peer.js';

const HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
// 127.0.0.1:50000 (C350) -> 127.0.0.1:8080 (1F90): the client's socket, inode 777; and the server's accepted side, 778.
const TCP =
  HEAD +
  '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 700 1 0000000000000000 100 0 0 10 0\n' +
  '   1: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 777 1 0000000000000000 20 4 30 10 -1\n' +
  '   2: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 778 1 0000000000000000 20 4 30 10 -1\n';

let dir: string;
let roots: Roots;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'peer-'));
  roots = { proc: path.join(dir, 'proc'), cgroup: path.join(dir, 'cg') };
  mkdirSync(path.join(roots.proc, 'net'), { recursive: true });
  mkdirSync(path.join(roots.proc, 'self'), { recursive: true });
  writeFileSync(path.join(roots.proc, 'net/tcp'), TCP);
  writeFileSync(path.join(roots.proc, 'self/cgroup'), '0::/user.slice/sp-runner-a.service\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OURS = '/user.slice/sp-runner-a.service';
/** Process `pid`, in cgroup `cg`, with fds pointing at `targets`. */
function proc(pid: number, targets: string[], cg = OURS) {
  const fd = path.join(roots.proc, String(pid), 'fd');
  mkdirSync(fd, { recursive: true });
  for (const [i, t] of targets.entries()) symlinkSync(t, path.join(fd, String(i)));
  writeFileSync(path.join(roots.proc, String(pid), 'cgroup'), `0::${cg}\n`);
}
function members(cg: string, pids: number[]) {
  mkdirSync(path.join(roots.cgroup, cg), { recursive: true });
  writeFileSync(path.join(roots.cgroup, cg, 'cgroup.procs'), pids.map((p) => `${p}\n`).join(''));
}

describe('peer', () => {
  it("refuses a peer in another session's cgroup, though the same user runs both", () => {
    members('user.slice/sp-runner-a.service', [10]);
    members('user.slice/sp-runner-b.service', [20]);
    proc(10, ['socket:[778]']);
    proc(20, ['socket:[777]'], '/user.slice/sp-runner-b.service');
    const a = attest(50000, 8080, roots);
    expect(a).toMatchObject({ ok: false, why: expect.stringContaining('777'), pids: 1, fds: 1 });
  });

  it('fails closed when it cannot tell', () => {
    members('user.slice/sp-runner-a.service', [10]);
    proc(10, ['socket:[777]']);
    expect(attest(50001, 8080, roots)).toMatchObject({ ok: false, why: expect.stringContaining('no socket') });
    writeFileSync(path.join(roots.proc, 'self/cgroup'), '1:name=systemd:/x\n');
    expect(attest(50000, 8080, roots)).toMatchObject({ ok: false, why: expect.stringContaining('cgroup v2') });
    writeFileSync(path.join(roots.proc, 'self/cgroup'), '0::/elsewhere\n');
    expect(attest(50000, 8080, roots)).toMatchObject({ ok: false, why: expect.stringContaining('ENOENT') });
    rmSync(path.join(roots.proc, 'net'), { recursive: true });
    expect(attest(50000, 8080, roots).ok).toBe(false);
  });

  it('refuses a process that left this cgroup between cgroup.procs and its fds', () => {
    members('user.slice/sp-runner-a.service', [10]);
    proc(10, ['socket:[777]'], '/user.slice/sp-runner-b.service');
    expect(attest(50000, 8080, roots)).toMatchObject({ ok: false, why: expect.stringContaining('777') });
    // Another process still in it that holds the same socket (a fork) does pass.
    members('user.slice/sp-runner-a.service', [10, 11]);
    proc(11, ['socket:[777]']);
    expect(attest(50000, 8080, roots)).toMatchObject({ ok: true, pid: 11 });
  });
});
