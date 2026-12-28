import { describe, expect, it } from 'vitest';
import { parseSliceMemory } from './memory.js';

const G = 1024 ** 3;
const stat = (anon: number, file: number, shmem: number) => `anon ${anon}\nfile ${file}\nkernel 1000\nshmem ${shmem}\nfile_mapped 0\n`;

describe('slice memory', () => {
  it('counts page cache as free and tmpfs as used', () => {
    // 32 GiB cap; 20 GiB charged: 6 anon, 14 file of which 8 the staged golden (shmem).
    const m = parseSliceMemory(`${32 * G}\n`, `${20 * G}\n`, stat(6 * G, 14 * G, 8 * G));
    expect(m).toEqual({ maxMiB: 32768, currentMiB: 20480, anonMiB: 6144, fileMiB: 14336, shmemMiB: 8192, freeMiB: 32768 - 14336 });
  });
});
