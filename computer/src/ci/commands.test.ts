import { describe, expect, it } from 'vitest';
import * as cmd from './commands.js';
import { loadCiConfig } from './config.js';

const c = loadCiConfig({ OC_CI_ROOT: '/data/ci' }).config;
const line = (x: cmd.Command) => [x.cmd, ...x.args].join(' ');

describe('ci commands', () => {
  it('goes through the helper by sudo -n for everything root does', () => {
    expect(line(cmd.netUp(c, 2))).toBe('/usr/bin/sudo -n /usr/local/libexec/oc-ci/oc-ci-vm net-up 2');
    expect(line(cmd.netDown(c, 2))).toBe('/usr/bin/sudo -n /usr/local/libexec/oc-ci/oc-ci-vm net-down 2');
    expect(line(cmd.stopVm(c, 3))).toBe('/usr/bin/sudo -n /usr/local/libexec/oc-ci/oc-ci-vm stop 3');
    expect(line(cmd.reapAll(c))).toBe('/usr/bin/sudo -n /usr/local/libexec/oc-ci/oc-ci-vm reap');
    expect(line(cmd.startVm(c, 1, 'noble-2x8', 8192, 'ondemand'))).toBe(
      '/usr/bin/sudo -n /usr/local/libexec/oc-ci/oc-ci-vm start 1 noble-2x8 8192 ondemand',
    );
  });

  it('builds the overlay and the resize as oc-ci', () => {
    const p = cmd.clonePaths(c.root, 1);
    expect(p).toMatchObject({ dir: '/data/ci/clones/1', disk: '/data/ci/clones/1/disk.qcow2', vsock: '/data/ci/clones/1/vsock.sock' });
    expect(line(cmd.createOverlay(c, '/data/ci/golden/g/disk.qcow2', p.disk))).toBe(
      '/usr/bin/qemu-img create -q -f qcow2 -F qcow2 -b /data/ci/golden/g/disk.qcow2 /data/ci/clones/1/disk.qcow2',
    );
    expect(line(cmd.resize(c, p.api, 4, 16384))).toBe(
      '/usr/local/libexec/oc-ci/ch-remote --api-socket /data/ci/clones/1/api.sock resize --cpus 4 --memory 16384M',
    );
  });

  it('parses units and namespaces', () => {
    expect(cmd.parseUnits('oc-ci-vm-0.service loaded active running x\noc-ci-vm-12.service loaded failed failed y\n')).toEqual([0, 12]);
    expect(cmd.parseUnits('')).toEqual([]);
    expect(cmd.parseNetns('oc-ci-3 (id: 0)\nother\noc-ci-10\noc-ci-x\n')).toEqual([3, 10]);
  });
});
