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
  it('starts a clone in its unit, namespace and cgroup, with paths from the env file', () => {
    const { code, out } = helper('start', '3', 'noble-2x8', '8192', 'ondemand');
    expect(code).toBe(0);
    const line = out.join(' ');
    for (const part of [
      '--unit=oc-ci-vm-3', '--slice=ci.slice', '-p User=oc-ci', '-p SupplementaryGroups=kvm',
      '-p NetworkNamespacePath=/run/netns/oc-ci-3', '-p BindPaths=/srv/ci/clones/3:/run/oc-ci-vm',
      '-p MemoryMax=8960M', '-p ProtectSystem=strict',
      '/usr/local/libexec/oc-ci/cloud-hypervisor --api-socket path=/run/oc-ci-vm/api.sock',
      '--restore source_url=file:///dev/shm/oc-ci/noble-2x8,memory_restore_mode=ondemand,resume=true',
    ]) expect(line).toContain(part);
  });

  it('builds a clone network: namespace, veth on 10.200.k.0/30, tap, NAT', () => {
    const { code, out } = helper('net-up', '7');
    expect(code).toBe(0);
    expect(out).toContain('ip netns add oc-ci-7');
    expect(out).toContain('ip link add vh-ci-7 type veth peer name vg0 netns oc-ci-7');
    expect(out).toContain('ip addr add 10.200.7.1/30 dev vh-ci-7');
    expect(out).toContain('ip -n oc-ci-7 route add default via 10.200.7.1');
    expect(out).toContain('ip -n oc-ci-7 tuntap add dev tap0 mode tap user oc-ci vnet_hdr');
    expect(out).toContain('ip netns exec oc-ci-7 iptables -w -t nat -A POSTROUTING -s 172.30.0.0/30 -o vg0 -j MASQUERADE');
  });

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

  it('parses as bash, with its installer and the golden build', () => {
    for (const f of ['ci-vm.sh', 'ci-runner.sh', 'ci-golden/build.sh']) {
      expect(spawnSync('bash', ['-n', path.resolve(import.meta.dirname, '../../deploy/vm', f)]).status, f).toBe(0);
    }
  });
});
