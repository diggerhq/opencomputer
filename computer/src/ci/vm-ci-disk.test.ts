// CI's own disk (deploy/vm/ci-disk.sh) is a shell script; this runs it against
// stubbed disk tools (blkid, lsblk, wipefs, mkfs.ext4, mount, findmnt,
// systemctl) that read their answers from files and log what they were asked,
// with a regular file as the device (OC_CI_DISK_TEST=1).
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '../../deploy/vm/ci-disk.sh');

const STUBS: Record<string, string> = {
  // State in $STUB/<name>; every call logged to $STUB/log.
  blkid: `case "$*" in *TYPE*) cat "$STUB/fstype" 2>/dev/null;; *LABEL*) cat "$STUB/label" 2>/dev/null;; *UUID*) cat "$STUB/uuid" 2>/dev/null;; esac`,
  lsblk: `case "$1" in -nro) echo disk; for i in $(seq 1 "$(cat "$STUB/parts" 2>/dev/null || echo 0)"); do echo "part$i"; done;; *) echo sda;; esac`,
  wipefs: `for i in $(seq 1 "$(cat "$STUB/sigs" 2>/dev/null || echo 0)"); do echo "0x0 sig"; done`,
  'mkfs.ext4': `echo "mkfs.ext4 $*" >> "$STUB/log"; echo ext4 > "$STUB/fstype"; echo oc-ci > "$STUB/label"; echo 1111-2222 > "$STUB/uuid"`,
  mount: `echo "mount $*" >> "$STUB/log"; [ -f "$STUB/mount-fails" ] && exit 32; touch "$1/.stub-mounted"`,
  mountpoint: `[ -f "$2/.stub-mounted" ]`,
  findmnt: `case "$*" in "-rno SOURCE") cat "$STUB/mounted" 2>/dev/null;; *" /") echo /dev/sda1;; "-no SOURCE "*/ci) cat "$STUB/cisrc" 2>/dev/null || exit 1;; *) cat "$STUB/datasrc" 2>/dev/null || exit 1;; esac`,
  blockdev: `cat "$STUB/devbytes"`,
  tune2fs: `printf 'Block count:              %s\\nBlock size:               4096\\n' "$(cat "$STUB/fsblocks")"`,
  resize2fs: `echo "resize2fs $*" >> "$STUB/log"`,
  systemctl: `echo "systemctl $*" >> "$STUB/log"; case "$1" in is-active) [ -f "$STUB/active" ];; list-units) cat "$STUB/units" 2>/dev/null;; esac`,
  id: 'exit 1',
};

interface Setup {
  device?: { fstype?: string; label?: string; uuid?: string; parts?: number; sigs?: number };
  env?: string;
  active?: boolean;
  units?: string;
  datasrc?: 'device';
  mountedElsewhere?: boolean;
  mounted?: boolean;
  dataGolden?: boolean;
  fstab?: string;
}

function fixture(setup: Setup) {
  const dir = mkdtempSync(path.join(tmpdir(), 'oc-ci-disk-'));
  const bin = path.join(dir, 'bin');
  const stub = path.join(dir, 'stub');
  const mnt = path.join(dir, 'ci');
  const data = path.join(dir, 'data');
  const dev = path.join(dir, 'lun1');
  const env = path.join(dir, 'ci.env');
  const fstab = path.join(dir, 'fstab');
  for (const d of [bin, stub, mnt, data]) mkdirSync(d, { recursive: true });
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  writeFileSync(path.join(stub, 'log'), '');
  writeFileSync(fstab, setup.fstab ?? 'UUID=aaaa / ext4 defaults 0 1\n');
  if (setup.env !== undefined) writeFileSync(env, setup.env);
  if (setup.device) {
    writeFileSync(dev, '');
    const d = setup.device;
    if (d.fstype) writeFileSync(path.join(stub, 'fstype'), `${d.fstype}\n`);
    if (d.label) writeFileSync(path.join(stub, 'label'), `${d.label}\n`);
    writeFileSync(path.join(stub, 'uuid'), `${d.uuid ?? '1111-2222'}\n`);
    writeFileSync(path.join(stub, 'parts'), String(d.parts ?? 0));
    writeFileSync(path.join(stub, 'sigs'), String(d.sigs ?? 0));
  }
  if (setup.datasrc) writeFileSync(path.join(stub, 'datasrc'), `${dev}\n`);
  if (setup.mountedElsewhere) writeFileSync(path.join(stub, 'mounted'), `${dev}\n`);
  if (setup.active) writeFileSync(path.join(stub, 'active'), '');
  if (setup.units) writeFileSync(path.join(stub, 'units'), setup.units);
  if (setup.mounted) writeFileSync(path.join(mnt, '.stub-mounted'), '');
  if (setup.dataGolden) {
    mkdirSync(path.join(data, 'ci/golden/noble-1'), { recursive: true });
    writeFileSync(path.join(data, 'ci/golden/noble-1/golden.json'), '{}');
  }
  const run = (...args: string[]) => {
    const r = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        STUB: stub,
        OC_CI_DISK_TEST: '1',
        OC_CI_DISK_DEVICES: `${path.join(dir, 'absent')} ${dev}`,
        OC_CI_DISK_MNT: mnt,
        OC_CI_DISK_DATA: data,
        OC_CI_DISK_ENV: env,
        OC_CI_DISK_FSTAB: fstab,
      },
    });
    return {
      code: r.status,
      out: r.stdout,
      err: r.stderr,
      log: readFileSync(path.join(stub, 'log'), 'utf8').trim().split('\n').filter(Boolean),
      env: existsSync(env) ? readFileSync(env, 'utf8') : null,
      fstab: readFileSync(fstab, 'utf8'),
    };
  };
  return { run, mnt, data, dev, envFile: env };
}

const TEMPLATE = '# oc-ci settings\n# OC_CI_ROOT=/data/ci\n# OC_CI_SLOTS=4\n';

describe('deploy/vm/ci-disk.sh', () => {
  it('refuses a disk with another filesystem, partitions or signatures, and CI stays on /data/ci', () => {
    for (const device of [{ fstype: 'xfs', label: 'x' }, { fstype: 'ext4', label: 'sp-data' }, { parts: 1 }, { sigs: 1 }]) {
      const f = fixture({ device, env: TEMPLATE });
      const r = f.run('run');
      expect(r.code, JSON.stringify(device)).toBe(0);
      expect(r.log.filter((l) => l.startsWith('mkfs') || l.startsWith('mount')), JSON.stringify(device)).toEqual([]);
      expect(r.err).toMatch(/not touching it/);
      expect(r.env).toBe(TEMPLATE);
      expect(r.fstab).not.toContain(f.mnt);
    }
  });

  it("refuses /data's disk and a device mounted elsewhere", () => {
    for (const setup of [{ datasrc: 'device' as const }, { mountedElsewhere: true }]) {
      const f = fixture({ device: {}, env: TEMPLATE, ...setup });
      const r = f.run('run');
      expect(r.code).toBe(0);
      expect(r.err).toMatch(/refusing/);
      expect(r.log).toEqual([]);
      expect(r.env).toBe(TEMPLATE);
    }
  });
});
