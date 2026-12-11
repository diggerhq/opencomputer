import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { howServed, parseMeta, resolveGolden, servedSizes, stage } from './golden.js';

async function makeGolden(root: string, name: string, meta: object = { name, cpus: 2, memoryMiB: 8192 }) {
  const dir = path.join(root, 'golden', name);
  await mkdir(path.join(dir, 'snapshot'), { recursive: true });
  await writeFile(path.join(dir, 'golden.json'), JSON.stringify(meta));
  await writeFile(path.join(dir, 'disk.qcow2'), 'disk');
  for (const f of ['config.json', 'state.json', 'memory-ranges']) await writeFile(path.join(dir, 'snapshot', f), `${f} of ${name}`);
  return dir;
}

describe('golden', () => {
  it('serves its own size, and larger ones only with hotplug room', () => {
    const m = parseMeta({ name: 'g', cpus: 2, memoryMiB: 8192 });
    expect(howServed(m, '2x8')).toBe('exact');
    expect(howServed(m, '4x16')).toBeUndefined();
    expect(servedSizes(m)).toEqual(['2x8']);
    const h = parseMeta({ name: 'g', cpus: 2, memoryMiB: 8192, hotplug: { maxCpus: 4, maxMemoryMiB: 16384 } });
    expect(servedSizes(h)).toEqual(['2x8', '4x16']);
    expect(howServed(h, '4x16')).toBe('resize');
    expect(howServed(parseMeta({ name: 'g', cpus: 4, memoryMiB: 16384 }), '2x8')).toBeUndefined();
  });

  it('rejects malformed metadata', () => {
    expect(() => parseMeta({ name: 'g', cpus: 0, memoryMiB: 8192 })).toThrow();
    expect(() => parseMeta({ name: 'g', cpus: 2, memoryMiB: 8192, hotplug: { maxCpus: 4 } })).toThrow();
    expect(() => parseMeta(null)).toThrow();
  });

  it('resolves current through its symlink and checks the files', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'oc-ci-golden-'));
    await makeGolden(root, 'noble-1');
    await symlink('noble-1', path.join(root, 'golden', 'current'));
    const g = await resolveGolden(root, 'current');
    expect(g.name).toBe('noble-1');
    expect(g.disk).toBe(path.join(root, 'golden', 'noble-1', 'disk.qcow2'));
    await expect(resolveGolden(root, 'missing')).rejects.toThrow();
    await makeGolden(root, 'liar', { name: 'other', cpus: 2, memoryMiB: 8192 });
    await expect(resolveGolden(root, 'liar')).rejects.toThrow(/names other/);
  });

  it('stages one golden in RAM, copying only when needed', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'oc-ci-golden-'));
    const shm = path.join(root, 'shm');
    await mkdir(path.join(shm, 'old'), { recursive: true });
    await makeGolden(root, 'g1');
    const g = await resolveGolden(root, 'g1');
    expect(await stage(g, shm)).toBe(true);
    expect(await readdir(shm)).toEqual(['g1']);
    expect(await readFile(path.join(shm, 'g1', 'state.json'), 'utf8')).toBe('state.json of g1');
    expect(await stage(g, shm)).toBe(false);
  });
});
