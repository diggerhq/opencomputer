// The oc-ci root helper is a shell script (deploy/vm/ci-vm.sh); this runs it
// in dry mode (it prints the commands it would run) to check what it builds
// and what it refuses.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '../../deploy/vm/ci-vm.sh');
const ENV = path.join(mkdtempSync(path.join(tmpdir(), 'oc-ci-vm-')), 'ci.env');
writeFileSync(ENV, '# test\nOC_CI_ROOT="/srv/ci"\nOC_CI_SLOTS=4\n');

function helper(...args: string[]) {
  const r = spawnSync('bash', [SCRIPT, ...args], { env: { PATH: process.env.PATH, OC_CI_VM_DRY: '1', OC_CI_VM_ENV: ENV }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout.trim().split('\n'), err: r.stderr };
}

describe('deploy/vm/ci-vm.sh', () => {
  it('blocks IMDS, the wireserver but DNS, the VNets and the host', () => {
    const { code, out } = helper('host-net', 'up');
    expect(code).toBe(0);
    const i = (s: string) => out.indexOf(s);
    expect(i('iptables -w -A OC-CI-FWD -d 169.254.0.0/16 -j DROP')).toBeGreaterThanOrEqual(0);
    expect(i('iptables -w -A OC-CI-FWD -d 168.63.129.16 -p udp --dport 53 -j ACCEPT')).toBeLessThan(i('iptables -w -A OC-CI-FWD -d 168.63.129.16 -j DROP'));
    expect(i('iptables -w -A OC-CI-FWD -d 10.0.0.0/8 -j DROP')).toBeLessThan(i('iptables -w -A OC-CI-FWD -j ACCEPT'));
    expect(out).toContain('iptables -w -t filter -I INPUT -i vh-ci+ -j DROP');
    expect(out).toContain('iptables -w -t filter -A FORWARD -i vh-ci+ -j DROP');
    expect(out).toContain('iptables -w -t nat -A POSTROUTING -s 10.200.0.0/16 ! -o vh-ci+ -j MASQUERADE');
  });

  it('refuses anything but an index, a golden name, a size and a mode it knows', () => {
    for (const args of [
      ['net-up', '64'], ['net-up', '-1'], ['net-up', '1;reboot'], ['stop', ''], ['net-down'],
      ['start', '1', '../etc', '8192', 'ondemand'], ['start', '1', 'g', '8192', 'fast'], ['start', '1', 'g', '99999999', 'ondemand'],
      ['start', '1', 'g', '8192'], ['host-net', 'sideways'], ['shell'],
    ]) {
      const r = helper(...args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.out.join('')).toBe('');
    }
  });
});
