// CI's golden from the release (deploy/vm/ci-golden-pull.sh) is a shell script;
// this runs it against a fake registry (token, manifest and blobs over HTTP),
// a stub build.sh (--from: checks the disk it is given, and a layer's base.qcow2
// beside it, and lays the golden out as build.sh does), a stub systemctl and a canned oc-ci status. Also
// ci-golden/build.sh's argument checks, which come before anything else.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '../../deploy/vm/ci-golden-pull.sh');
const BUILD = path.resolve(import.meta.dirname, '../../deploy/vm/ci-golden/build.sh');
const HAS_ZSTD = spawnSync('zstd', ['--version']).status === 0;
const REPO = 'diggerhq/oc-ci-golden';
const DISK = Buffer.from('QFI\xfb fake qcow2 for the test\n'.repeat(100), 'latin1');
const BASE_DISK = Buffer.from('QFI\xfb fake base qcow2 for the test\n'.repeat(100), 'latin1');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

interface Artifact {
  manifest: Buffer;
  digest: string;
  blobs: Map<string, Buffer>;
}

/**
 * An artifact as ci-golden.yml pushes it: disk.json and the disk's zstd stream split in
 * parts (disk.qcow2.zst.000, ...), one layer each, by mediaType and title. The parts are
 * listed out of order (the pull orders them by title).
 */
function artifact(
  dir: string,
  opts: { corruptDisk?: boolean; artifactType?: string; allocatedBytes?: number; titles?: string[]; disk?: Buffer; meta?: object } = {},
): Artifact {
  const raw = path.join(dir, 'disk.qcow2');
  writeFileSync(raw, opts.disk ?? DISK);
  const z = spawnSync('zstd', ['-q', '-f', '--long=27', raw, '-o', `${raw}.zst`]);
  if (z.status !== 0) throw new Error(`zstd: ${z.stderr}`);
  const zst = readFileSync(`${raw}.zst`);
  const third = Math.ceil(zst.length / 3);
  const parts = [0, 1, 2].map((i) => zst.subarray(i * third, (i + 1) * third));
  const meta = Buffer.from(`${JSON.stringify({ runnerVersion: '2.339.0', diskAllocatedBytes: opts.allocatedBytes ?? DISK.length, ...opts.meta })}\n`);
  const layer = (b: Buffer, mediaType: string, title: string) => ({
    mediaType,
    digest: `sha256:${sha(b)}`,
    size: b.length,
    annotations: { 'org.opencontainers.image.title': title },
  });
  const DISK_TYPE = 'application/vnd.opencomputer.ci-golden.disk.v1.qcow2+zstd';
  const titles = opts.titles ?? ['disk.qcow2.zst.000', 'disk.qcow2.zst.001', 'disk.qcow2.zst.002'];
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      artifactType: opts.artifactType ?? 'application/vnd.opencomputer.ci-golden.v1',
      config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: `sha256:${sha('{}')}`, size: 2 },
      layers: [
        layer(parts[2], DISK_TYPE, titles[2]),
        layer(parts[0], DISK_TYPE, titles[0]),
        layer(parts[1], DISK_TYPE, titles[1]),
        layer(meta, 'application/vnd.opencomputer.ci-golden.meta.v1+json', 'disk.json'),
      ],
    }),
  );
  const blobs = new Map(parts.map((b) => [`sha256:${sha(b)}`, b]));
  if (opts.corruptDisk) blobs.set(`sha256:${sha(parts[1])}`, Buffer.concat([parts[1], Buffer.from('x')]));
  blobs.set(`sha256:${sha(meta)}`, meta);
  return { manifest, digest: `sha256:${sha(manifest)}`, blobs };
}

/** A base (ci-golden.yml's base job) and a layer on it, the layer naming it in disk.json "base.ref". */
function layered(
  runnerVersion = '2.339.0',
  base = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-base-')), {
    disk: BASE_DISK,
    artifactType: 'application/vnd.opencomputer.ci-golden.base.v1',
  }),
) {
  const layer = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')), {
    meta: { runnerVersion, base: { ref: `ghcr.io/${REPO}@${base.digest}` } },
  });
  return { base, layer };
}

let server: Server;
let registry = '';
let current: Artifact | undefined;
/** Served besides current, by digest: bases. */
let others: Artifact[] = [];
const requests: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = req.url ?? '';
    requests.push(url);
    if (url.startsWith('/token?')) return res.end(JSON.stringify({ token: 'anon' }));
    if (req.headers.authorization !== 'Bearer anon') return res.writeHead(401).end();
    const m = url.match(/^\/v2\/diggerhq\/oc-ci-golden\/(manifests|blobs)\/(sha256:[0-9a-f]{64})$/);
    const all = [...(current ? [current] : []), ...others];
    const body = !m
      ? undefined
      : m[1] === 'manifests'
        ? all.find((a) => a.digest === m[2])?.manifest
        : all.map((a) => a.blobs.get(m[2])).find(Boolean);
    if (!body) return res.writeHead(404).end();
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const STUB_BUILD = `#!/usr/bin/env bash
# build.sh --from <disk> <name>, as far as the pull sees it.
set -euo pipefail
echo "build $* source=$GOLDEN_SOURCE hotplug=$MAX_CPUS/$HOTPLUG_MIB" >> "$STUB/log"
cmp -s "$2" "$STUB/expected-disk" || { echo "not the disk" >&2; exit 1; }
[ -f "$(dirname "$2")/disk.json" ] || { echo "no disk.json" >&2; exit 1; }
b="$(dirname "$2")/base.qcow2"
if [ -f "$STUB/expected-base" ]; then
  cmp -s "$b" "$STUB/expected-base" || { echo "not the base" >&2; exit 1; }
  [ "$(stat -c %h "$b")" -ge 2 ] || { echo "base.qcow2 is not linked from the cache" >&2; exit 1; }
elif [ -e "$b" ]; then echo "a base.qcow2 for a disk without one" >&2; exit 1; fi
d="$CI_ROOT/golden/$3"; mkdir -p "$d"
if [ -f "$b" ]; then mv "$b" "$d/base.qcow2"; fi
printf '{"name":"%s","cpus":2,"memoryMiB":8192,"source":"%s"}\\n' "$3" "$GOLDEN_SOURCE" > "$d/golden.json"
ln -sfn "$3" "$CI_ROOT/golden/current"
`;

function fixture(setup: { pin?: string | null; enabled?: boolean; env?: string; status?: object | null; active?: boolean; minFreeGib?: string }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'oc-ci-pull-'));
  const bin = path.join(dir, 'bin');
  const stub = path.join(dir, 'stub');
  const root = path.join(dir, 'ci');
  for (const d of [bin, stub, path.join(root, 'golden')]) mkdirSync(d, { recursive: true });
  const write = (f: string, body: string, mode = 0o644) => {
    writeFileSync(f, body);
    chmodSync(f, mode);
  };
  write(
    path.join(bin, 'systemctl'),
    `#!/usr/bin/env bash\necho "systemctl $*" >> "$STUB/log"\ncase "$1" in is-active) [ -f "$STUB/active" ];; esac\n`,
    0o755,
  );
  write(path.join(bin, 'chown'), '#!/usr/bin/env bash\nexit 0\n', 0o755);
  write(path.join(dir, 'build.sh'), STUB_BUILD, 0o755);
  write(path.join(stub, 'log'), '');
  writeFileSync(path.join(stub, 'expected-disk'), DISK);
  writeFileSync(path.join(dir, 'ci.env'), setup.env ?? `OC_CI_ROOT=${root}\n`);
  if (setup.enabled !== false) writeFileSync(path.join(dir, 'ci.enabled'), '');
  if (setup.pin !== null) writeFileSync(path.join(dir, 'ci-golden.pin'), `${setup.pin ?? `ghcr.io/${REPO}@${current?.digest}`}\n`);
  if (setup.status !== null) writeFileSync(path.join(stub, 'status.json'), JSON.stringify(setup.status ?? { ok: true, clones: [] }));
  if (setup.active) writeFileSync(path.join(stub, 'active'), '');
  const run = (env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string; err: string; log: string[] }>((resolve) => {
      const p = spawn('bash', [SCRIPT], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          STUB: stub,
          OC_CI_PULL_MARKER: path.join(dir, 'ci.enabled'),
          OC_CI_PULL_ENV: path.join(dir, 'ci.env'),
          OC_CI_PULL_PIN: path.join(dir, 'ci-golden.pin'),
          OC_CI_PULL_REGISTRY: registry,
          OC_CI_PULL_BUILD: path.join(dir, 'build.sh'),
          OC_CI_PULL_STATUS: `cat "${path.join(stub, 'status.json')}"`,
          OC_CI_PULL_LOCK: path.join(dir, 'lock'),
          PULL_MIN_FREE_GIB: setup.minFreeGib ?? '0',
          ...env,
        },
      });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => resolve({ code, out, err, log: readFileSync(path.join(stub, 'log'), 'utf8').trim().split('\n').filter(Boolean) }));
    });
  const status = (s: object) => writeFileSync(path.join(stub, 'status.json'), JSON.stringify(s));
  const pin = (a: Artifact) => writeFileSync(path.join(dir, 'ci-golden.pin'), `ghcr.io/${REPO}@${a.digest}\n`);
  const expectBase = (b: Buffer) => writeFileSync(path.join(stub, 'expected-base'), b);
  return { dir, root, run, status, pin, expectBase };
}

describe.skipIf(!HAS_ZSTD)('deploy/vm/ci-golden-pull.sh', () => {
  beforeAll(() => {
    others = [];
  });
  it('pulls the pinned digest, checks it, snapshots it with build.sh --from, and restarts an idle oc-ci serving another golden', async () => {
    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')));
    const f = fixture({ status: { ok: true, golden: 'noble-old', clones: [] }, active: true });
    const name = `ghcr-${current.digest.slice(7, 19)}`;
    const pin = `ghcr.io/${REPO}@${current.digest}`;
    requests.length = 0;
    const r = await f.run();
    expect(r.code, r.err).toBe(0);
    expect(r.log).toContain(`build --from ${f.root}/golden/.pull-${current.digest.slice(7, 19)}/disk.qcow2 ${name} source=${pin} hotplug=8/24576`);
    expect(readlinkSync(path.join(f.root, 'golden/current'))).toBe(name);
    expect(r.log).toContain('systemctl restart oc-ci.service');
    expect(existsSync(path.join(f.root, `golden/.pull-${current.digest.slice(7, 19)}`))).toBe(false);
    expect(requests.some((u) => u.includes('/manifests/'))).toBe(true);

    // Again, oc-ci now serving it: nothing pulled, nothing restarted.
    f.status({ ok: true, golden: name, clones: [] });
    requests.length = 0;
    const again = await f.run();
    expect(again.code, again.err).toBe(0);
    expect(again.out).toContain('already');
    expect(again.log).toEqual(r.log);
    expect(requests).toEqual([]);
  });

  it('removes ghcr-* goldens nothing uses, and never one built by hand', async () => {
    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')));
    const f = fixture({ status: { ok: true, clones: [] } });
    for (const n of ['ghcr-000000000000', 'noble-2x8-manual']) mkdirSync(path.join(f.root, 'golden', n));
    const r = await f.run();
    expect(r.code, r.err).toBe(0);
    expect(existsSync(path.join(f.root, 'golden/ghcr-000000000000'))).toBe(false);
    expect(existsSync(path.join(f.root, 'golden/noble-2x8-manual'))).toBe(true);
    // oc-ci without a golden picks it up by itself: no restart.
    expect(r.log.filter((l) => l.includes('restart'))).toEqual([]);
  });

  it('leaves a busy oc-ci and the golden it serves alone', async () => {
    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')));
    const f = fixture({ status: { ok: true, golden: 'ghcr-aaaaaaaaaaaa', clones: [{ jobId: 'j' }] }, active: true });
    mkdirSync(path.join(f.root, 'golden/ghcr-aaaaaaaaaaaa'));
    const r = await f.run();
    expect(r.code, r.err).toBe(0);
    expect(r.err).toMatch(/jobs running/);
    expect(r.log.filter((l) => l.includes('restart'))).toEqual([]);
    expect(existsSync(path.join(f.root, 'golden/ghcr-aaaaaaaaaaaa'))).toBe(true);
  });

  it('refuses a blob that is not its digest, and a manifest of something else', async () => {
    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')), { corruptDisk: true });
    const bad = fixture({});
    const r = await bad.run();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/disk\.qcow2\.zst\.001 is not \d+ bytes/);
    expect(r.log.filter((l) => l.startsWith('build'))).toEqual([]);
    expect(existsSync(path.join(bad.root, 'golden/current'))).toBe(false);

    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')), { artifactType: 'application/vnd.oci.image.config.v1+json' });
    const other = await fixture({}).run();
    expect(other.code).toBe(1);
    expect(other.err).toMatch(/is not a CI golden disk/);
  });

  it('refuses parts that are not .000 on, and a pull with no room for the disk', async () => {
    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')), {
      titles: ['disk.qcow2.zst.000', 'disk.qcow2.zst.002', 'disk.qcow2.zst.003'],
    });
    const gap = await fixture({}).run();
    expect(gap.code).toBe(1);
    expect(gap.err).toMatch(/parts are not disk\.qcow2\.zst\.000 on: 'disk\.qcow2\.zst\.002'/);

    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')), { allocatedBytes: 2 ** 60 });
    const full = fixture({});
    const r = await full.run();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/GiB free; this pull needs \d+/);
    expect(r.log.filter((l) => l.startsWith('build'))).toEqual([]);
    expect(requests.some((u) => u.endsWith(current?.digest ?? '-'))).toBe(true);

    // A small disk, but less free than the floor.
    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')));
    const floor = await fixture({ minFreeGib: String(2 ** 40) }).run();
    expect(floor.code).toBe(1);
    expect(floor.err).toMatch(new RegExp(`GiB free; this pull needs ${2 ** 40}$`, 'm'));
  });

  it('does nothing without CI, without a pin, with OC_CI_GOLDEN_PULL=off, and refuses a malformed pin', async () => {
    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')));
    requests.length = 0;
    for (const setup of [{ enabled: false }, { pin: null }, { env: 'OC_CI_GOLDEN_PULL=off\n' }]) {
      const r = await fixture(setup).run();
      expect(r.code, JSON.stringify(setup)).toBe(0);
      expect(r.log, JSON.stringify(setup)).toEqual([]);
    }
    const bad = await fixture({ pin: 'ghcr.io/diggerhq/computer-session@sha256:' + 'a'.repeat(64) }).run();
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/is not ghcr.io\/diggerhq\/oc-ci-golden@sha256/);
    expect(requests).toEqual([]);
  });

  it("pulls a layer's base once into golden/.base, links it beside the layer, and drops it when no golden is on it", async () => {
    const one = layered('2.339.0');
    current = one.layer;
    others = [one.base];
    const f = fixture({ status: { ok: true, clones: [] } });
    f.expectBase(BASE_DISK);
    const cache = path.join(f.root, `golden/.base/${one.base.digest.slice(7)}.qcow2`);
    requests.length = 0;
    const r = await f.run();
    expect(r.code, r.err).toBe(0);
    expect(requests.filter((u) => u.includes('/manifests/'))).toEqual([
      `/v2/${REPO}/manifests/${one.layer.digest}`,
      `/v2/${REPO}/manifests/${one.base.digest}`,
    ]);
    const first = `ghcr-${one.layer.digest.slice(7, 19)}`;
    expect(readFileSync(cache)).toEqual(BASE_DISK);
    expect(statSync(cache).mode & 0o777).toBe(0o440);
    expect(statSync(cache).nlink).toBe(2);
    expect(statSync(path.join(f.root, 'golden', first, 'base.qcow2')).ino).toBe(statSync(cache).ino);
    expect(readdirSync(path.join(f.root, 'golden/.base'))).toEqual([path.basename(cache)]);

    // A new layer on the same base: only the layer comes, and it needs no floor of room.
    const two = layered('2.340.0', one.base);
    current = two.layer;
    f.pin(two.layer);
    requests.length = 0;
    const again = await f.run({ PULL_MIN_FREE_GIB: String(2 ** 40) });
    expect(again.code, again.err).toBe(0);
    expect(again.out).toContain('is here already');
    expect(requests.filter((u) => u.includes('/manifests/'))).toEqual([`/v2/${REPO}/manifests/${two.layer.digest}`]);
    expect(requests.some((u) => [...one.base.blobs.keys()].some((d) => u.endsWith(d)))).toBe(false);
    expect(existsSync(path.join(f.root, 'golden', first))).toBe(false);
    expect(statSync(cache).nlink).toBe(2);

    // A layer on another base: that base comes (with the floor), and the old one goes with its last golden.
    const BASE2 = Buffer.from('QFI\xfb another base\n'.repeat(50), 'latin1');
    const three = layered(
      '2.340.0',
      artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-base-')), { disk: BASE2, artifactType: 'application/vnd.opencomputer.ci-golden.base.v1' }),
    );
    current = three.layer;
    others = [three.base];
    f.pin(three.layer);
    f.expectBase(BASE2);
    const floor = await f.run({ PULL_MIN_FREE_GIB: String(2 ** 40) });
    expect(floor.code).toBe(1);
    expect(floor.err).toMatch(new RegExp(`GiB free; this pull needs ${2 ** 40}$`, 'm'));
    const third = await f.run();
    expect(third.code, third.err).toBe(0);
    expect(existsSync(cache)).toBe(false);
    expect(readdirSync(path.join(f.root, 'golden/.base'))).toEqual([`${three.base.digest.slice(7)}.qcow2`]);
  });

  it('refuses a base that is not a base, or not in oc-ci-golden', async () => {
    const wrong = layered('2.339.0', artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-base-')), { disk: BASE_DISK }));
    current = wrong.layer;
    others = [wrong.base];
    const f = fixture({});
    f.expectBase(BASE_DISK);
    const r = await f.run();
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/is not a CI golden base disk/);
    expect(r.log.filter((l) => l.startsWith('build'))).toEqual([]);
    expect(readdirSync(path.join(f.root, 'golden/.base'))).toEqual([]);

    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')), {
      meta: { base: { ref: `ghcr.io/diggerhq/other@sha256:${'a'.repeat(64)}` } },
    });
    const elsewhere = await fixture({}).run();
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.err).toMatch(/names a base that is not ghcr.io\/diggerhq\/oc-ci-golden@sha256/);
    others = [];
  });

  it('makes an earlier pull of the pin current again without pulling', async () => {
    current = artifact(mkdtempSync(path.join(tmpdir(), 'oc-ci-art-')));
    const f = fixture({ status: null });
    const name = `ghcr-${current.digest.slice(7, 19)}`;
    mkdirSync(path.join(f.root, 'golden', name));
    writeFileSync(path.join(f.root, 'golden', name, 'golden.json'), JSON.stringify({ name, source: `ghcr.io/${REPO}@${current.digest}` }));
    mkdirSync(path.join(f.root, 'golden/noble-manual'));
    symlinkSync('noble-manual', path.join(f.root, 'golden/current'));
    requests.length = 0;
    const r = await f.run();
    expect(r.code, r.err).toBe(0);
    expect(readlinkSync(path.join(f.root, 'golden/current'))).toBe(name);
    expect(requests).toEqual([]);
  });
});

describe('deploy/vm/ci-golden/build.sh arguments', () => {
  const build = (...args: string[]) => spawnSync('bash', [BUILD, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  it('refuses what is not <name>, --base <outdir>, --layer <base.qcow2> <outdir> or --from <disk> <name>, before anything runs', () => {
    for (const args of [
      [],
      ['Bad Name'],
      ['current'],
      ['--disk-only', '/tmp/x'],
      ['--base'],
      ['--base', '/tmp/x', 'extra'],
      ['--layer', '/tmp/base.qcow2'],
      ['--layer', '/tmp/base.qcow2', '/tmp/x', 'extra'],
      ['--from', '/tmp/d.qcow2'],
      ['--from', '/tmp/d.qcow2', '../x'],
      ['a', 'b'],
    ]) {
      const r = build(...args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.stderr, JSON.stringify(args)).toMatch(/usage: build.sh/);
    }
  });
  it('takes the four forms (and then needs root)', () => {
    if (process.getuid?.() === 0) return;
    for (const args of [
      ['noble-2x8'],
      ['--base', '/tmp/x'],
      ['--layer', '/tmp/base.qcow2', '/tmp/x'],
      ['--from', '/tmp/d.qcow2', 'ghcr-0123456789ab'],
    ]) {
      const r = build(...args);
      expect(r.stderr, JSON.stringify(args)).toMatch(/run as root/);
    }
  });
});
