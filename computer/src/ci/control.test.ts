import { describe, expect, it, vi } from 'vitest';
import { handle } from './control.js';
import { CiService } from './service.js';
import { FakeGuest, fakeExec, golden, memLog, tmpConfig } from './test-fakes.js';

const JIT = 'c2VjcmV0LWppdA==';

async function service(opts: { hang?: boolean; meta?: object; noGolden?: boolean; freeMiB?: () => number | undefined; env?: Record<string, string> } = {}) {
  const config = await tmpConfig(opts.env);
  const { exec, lines } = fakeExec();
  const { log, events } = memLog();
  const s = new CiService({
    config, exec, log,
    sliceMemory: () => {
      const free = opts.freeMiB?.();
      return free === undefined ? undefined : { maxMiB: 32768, currentMiB: 32768 - free, anonMiB: 0, fileMiB: 0, shmemMiB: 0, freeMiB: free };
    },
    reach: async () => new FakeGuest({ run: opts.hang ? ['hang'] : [{ t: 'exit', code: 0 }] }).conn(),
    loadGolden: async () => {
      if (opts.noGolden) throw new Error('ENOENT golden/current');
      return golden(config.root, opts.meta);
    },
  });
  await s.reload();
  return { s, config, lines, events, log };
}

describe('CiService and its control socket', () => {
  it('refuses what does not fit, a duplicate, a size the golden lacks, and bad requests', async () => {
    const { s, log } = await service({ hang: true, meta: { hotplug: { maxCpus: 8, maxMemoryMiB: 32768 } } });
    const assign = (jobId: string, size: string, jitConfig = JIT) => handle({ op: 'assign', jobId, size, jitConfig }, s, log);
    expect(await assign('a', '4x16')).toMatchObject({ ok: true, index: 0 });
    expect(await assign('a', '2x8')).toMatchObject({ ok: false, code: 'duplicate' });
    expect(await assign('b', '8x32')).toMatchObject({ ok: false, code: 'no-memory' });
    expect(await assign('c', '2x8')).toMatchObject({ ok: true, index: 1 });
    expect(await assign('d', '2x8')).toMatchObject({ ok: true, index: 2 });
    expect(await assign('e', '2x8')).toMatchObject({ ok: false, code: 'no-memory', error: expect.stringMatching(/memory is unknown/) });
    expect(await assign('f', '16x64')).toMatchObject({ ok: false, code: 'bad-request' });
    expect(await assign('../x', '2x8')).toMatchObject({ ok: false, code: 'bad-request' });
    expect(await assign('g', '2x8', 'not a config; rm -rf /')).toMatchObject({ ok: false, code: 'bad-request' });
    expect(await handle({ op: 'nope' }, s, log)).toMatchObject({ ok: false, code: 'bad-request' });
    await vi.waitFor(() => expect(s.status().clones.map((c) => c.state)).toEqual(['running', 'running', 'running']));
    expect(await handle({ op: 'drain', timeoutSec: 5, cancel: true }, s, log)).toEqual({ ok: true, drained: true });
    expect(s.status()).toMatchObject({ ready: false, draining: true, freeSlots: 4, clones: [] });
    expect(await assign('h', '2x8')).toMatchObject({ ok: false, code: 'draining' });
  });
});
