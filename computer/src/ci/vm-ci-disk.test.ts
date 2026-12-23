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
  it('formats a blank disk, mounts it at /ci from fstab by UUID, and points oc-ci at it', () => {
    const f = fixture({ device: {}, env: TEMPLATE });
    const r = f.run('run');
    expect(r.code, r.err).toBe(0);
    expect(r.log).toContain(`mkfs.ext4 -q -L oc-ci -m 0 ${f.dev}`);
    expect(r.log).toContain(`mount ${f.mnt}`);
    expect(r.fstab).toContain(`UUID=1111-2222 ${f.mnt} ext4 defaults,noatime,nofail,x-systemd.device-timeout=10s 0 2\n`);
    expect(r.env).toBe(`# oc-ci settings\nOC_CI_ROOT=${f.mnt}\n# OC_CI_SLOTS=4\n`);
    for (const d of ['golden', 'clones', 'logs']) expect(existsSync(path.join(f.mnt, d)), d).toBe(true);
    // Again: nothing to do, the fstab line is not duplicated.
    const again = f.run('run');
    expect(again.code).toBe(0);
    expect(again.log).toEqual(r.log);
    expect(again.fstab.match(/1111-2222/g)).toHaveLength(1);
  });

  it('keeps an ext4 disk labelled oc-ci: never formats it again', () => {
    const f = fixture({ device: { fstype: 'ext4', label: 'oc-ci', uuid: 'beef' }, env: TEMPLATE });
    const r = f.run('run');
    expect(r.code, r.err).toBe(0);
    expect(r.log.some((l) => l.startsWith('mkfs'))).toBe(false);
    expect(r.fstab).toContain(`UUID=beef ${f.mnt} ext4`);
    expect(r.env).toContain(`OC_CI_ROOT=${f.mnt}\n`);
  });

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

  it('without the disk: nothing written; a root left at /ci goes back to /data/ci', () => {
    const none = fixture({ env: TEMPLATE });
    expect(none.run('run')).toMatchObject({ code: 0, env: TEMPLATE, log: [] });
    // The disk went (detached, or a computer recreated without it): the root it left behind.
    const f = fixture({});
    writeFileSync(f.envFile, `# oc-ci settings\nOC_CI_ROOT="${f.mnt}"\nOC_CI_SLOTS=2\n`);
    const r = f.run('run');
    expect(r.code, r.err).toBe(0);
    expect(r.env).toBe(`# oc-ci settings\n# OC_CI_ROOT=${f.data}/ci\nOC_CI_SLOTS=2\n`);
  });

  it("leaves an operator's own root alone, and adds the line to an env file without one", () => {
    const own = fixture({ device: {}, env: 'OC_CI_ROOT=/srv/ci\n' });
    const r = own.run('run');
    expect(r.code).toBe(0);
    expect(r.env).toBe('OC_CI_ROOT=/srv/ci\n');
    const bare = fixture({ device: {}, env: 'OC_CI_SLOTS=4\n' });
    expect(bare.run('run').env).toBe(`OC_CI_SLOTS=4\nOC_CI_ROOT=${bare.mnt}\n`);
    const missing = fixture({ device: {} });
    expect(missing.run('run').env).toBe(`OC_CI_ROOT=${missing.mnt}\n`);
  });

  it('waits while oc-ci runs clones; once idle it stops oc-ci, copies the goldens, switches and starts it again', () => {
    const busy = fixture({ device: {}, env: TEMPLATE, active: true, units: 'oc-ci-vm-0.service loaded active running clone 0\n', dataGolden: true });
    const r = busy.run('run');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/once it is idle/);
    expect(r.env).toBe(TEMPLATE);
    expect(r.log).toContain(`mount ${busy.mnt}`);
    expect(r.log).not.toContain('systemctl stop oc-ci.service');

    const idle = fixture({ device: {}, env: TEMPLATE, active: true, dataGolden: true });
    const s = idle.run('run');
    expect(s.code, s.err).toBe(0);
    const order = s.log.filter((l) => /oc-ci.service$/.test(l) && !l.includes('is-active'));
    expect(order).toEqual(['systemctl stop oc-ci.service', 'systemctl start --no-block oc-ci.service']);
    expect(readFileSync(path.join(idle.mnt, 'golden/noble-1/golden.json'), 'utf8')).toBe('{}');
    expect(existsSync(path.join(idle.data, 'ci/golden/noble-1/golden.json'))).toBe(true);
    expect(s.env).toContain(`OC_CI_ROOT=${idle.mnt}\n`);
  });

  it('a mount that fails leaves CI where it was', () => {
    const f = fixture({ device: { fstype: 'ext4', label: 'oc-ci' }, env: TEMPLATE });
    writeFileSync(path.join(path.dirname(f.dev), 'stub/mount-fails'), '');
    const r = f.run('run');
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/mounting .* failed/);
    expect(r.env).toBe(TEMPLATE);
  });

  it("grows /ci's ext4 online when its disk grew, by 1 GiB or more, and never otherwise", () => {
    const GiB = 2 ** 30;
    for (const [disk, fs, grows] of [
      [512, 256, true],
      [256, 256, false],
      [256.5, 256, false],
    ] as const) {
      const f = fixture({ device: { fstype: 'ext4', label: 'oc-ci' }, env: `OC_CI_ROOT=${path.join(tmpdir(), 'x')}\n`, mounted: true });
      const stub = path.join(path.dirname(f.mnt), 'stub');
      writeFileSync(path.join(stub, 'cisrc'), `${f.dev}\n`);
      writeFileSync(path.join(stub, 'devbytes'), String(disk * GiB));
      writeFileSync(path.join(stub, 'fsblocks'), String((fs * GiB) / 4096));
      const r = f.run('run');
      expect(r.code, r.err).toBe(0);
      expect(r.log.includes(`resize2fs ${f.dev}`), `${disk}/${fs}`).toBe(grows);
      if (grows) expect(r.out).toContain(`growing ${f.mnt} from 256 to 512 GiB`);
    }
  });

  it('decides format, keep or refuse from what is on the device', () => {
    const decide = (...a: string[]) => spawnSync('bash', [SCRIPT, 'decide', ...a], { encoding: 'utf8' }).stdout.trim();
    expect(decide('', '', '0', '0')).toBe('format');
    expect(decide('ext4', 'oc-ci', '0', '0')).toBe('keep');
    expect(decide('', '', '1', '0')).toMatch(/^refuse/);
    expect(decide('', '', '0', '2')).toMatch(/^refuse/);
    expect(decide('ext4', 'sp-data', '0', '0')).toMatch(/^refuse/);
    expect(spawnSync('bash', ['-n', SCRIPT]).status).toBe(0);
  });
});
