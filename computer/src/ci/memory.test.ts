import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSliceMemory, readSliceMemory } from './memory.js';

const G = 1024 ** 3;
const stat = (anon: number, file: number, shmem: number) => `anon ${anon}\nfile ${file}\nkernel 1000\nshmem ${shmem}\nfile_mapped 0\n`;

describe('slice memory', () => {
  it('counts page cache as free and tmpfs as used', () => {
    // 32 GiB cap; 20 GiB charged: 6 anon, 14 file of which 8 the staged golden (shmem).
    const m = parseSliceMemory(`${32 * G}\n`, `${20 * G}\n`, stat(6 * G, 14 * G, 8 * G));
    expect(m).toEqual({ maxMiB: 32768, currentMiB: 20480, anonMiB: 6144, fileMiB: 14336, shmemMiB: 8192, freeMiB: 32768 - 14336 });
  });

  it('is unknown without a cap or with a malformed file', () => {
    expect(parseSliceMemory('max\n', '100\n', stat(0, 0, 0))).toBeUndefined();
    expect(parseSliceMemory('100', 'x', stat(0, 0, 0))).toBeUndefined();
    expect(parseSliceMemory('100', '50', 'anon 1\n')).toBeUndefined();
  });

  it('reads a cgroup directory, and a missing one is unknown', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-ci-cg-'));
    await writeFile(path.join(dir, 'memory.max'), `${16 * G}\n`);
    await writeFile(path.join(dir, 'memory.current'), `${4 * G}\n`);
    await writeFile(path.join(dir, 'memory.stat'), stat(4 * G, 0, 0));
    expect(readSliceMemory(dir)?.freeMiB).toBe(12 * 1024);
    expect(readSliceMemory(path.join(dir, 'nope'))).toBeUndefined();
  });
});
