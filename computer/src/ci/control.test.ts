import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { askCi } from '../ci-protocol.js';
import { handle, serveControl } from './control.js';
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

const settle = () => new Promise((r) => setTimeout(r, 30));

describe('CiService and its control socket', () => {
  it('is not ready without a golden, and says why', async () => {
    const { s, log } = await service({ noGolden: true });
    expect(s.status()).toMatchObject({ ready: false, reason: expect.stringMatching(/no golden image: ENOENT/), sizes: [] });
    expect(await handle({ op: 'assign', jobId: 'j', size: '2x8', jitConfig: JIT }, s, log)).toMatchObject({ ok: false, code: 'unavailable' });
  });

  it('assigns, runs and frees the slot', async () => {
    const { s, log } = await service();
    expect(await handle({ op: 'health' }, s, log)).toMatchObject({ ok: true, ready: true, freeSlots: 4, sizes: ['2x8'] });
    expect(await handle({ op: 'assign', jobId: 'j1', size: '2x8', jitConfig: JIT }, s, log)).toEqual({ ok: true, index: 0 });
    await settle();
    const st = await handle({ op: 'status' }, s, log);
    expect(st).toMatchObject({ ok: true, freeSlots: 4, clones: [], recent: [{ jobId: 'j1', state: 'done' }] });
    expect(JSON.stringify(st)).not.toContain(JIT);
  });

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
    await settle();
    expect(s.status().clones.map((c) => c.state)).toEqual(['running', 'running', 'running']);
    expect(await handle({ op: 'drain', timeoutSec: 5, cancel: true }, s, log)).toEqual({ ok: true, drained: true });
    expect(s.status()).toMatchObject({ ready: false, draining: true, freeSlots: 4, clones: [] });
    expect(await assign('h', '2x8')).toMatchObject({ ok: false, code: 'draining' });
  });

  it('bursts past the guaranteed slots only with the free memory, and reports it', async () => {
    let free: number | undefined = 30_000;
    const { s, log, events } = await service({ hang: true, freeMiB: () => free });
    const assign = (jobId: string) => handle({ op: 'assign', jobId, size: '2x8', jitConfig: JIT }, s, log);
    for (const j of ['a', 'b', 'c', 'd']) expect(await assign(j)).toMatchObject({ ok: true });
    // Four clones start at once: each counts its 2 GiB start reserve until running.
    expect(s.status()).toMatchObject({ freeSlots: 0, usedSlots: 4, burstUsed: 0, guaranteedSlots: 4, burstSlots: 8 });
    expect(s.status().burstNeedMiB).toBeLessThanOrEqual(10240 + 4 * 2048);
    await settle();
    expect(s.status()).toMatchObject({ burstNeedMiB: 10240, burstFreeSlots: 4, memory: { freeMiB: 30_000 } });
    expect(await assign('e')).toMatchObject({ ok: true, index: 4 });
    expect(s.status().clones.find((c) => c.jobId === 'e')).toMatchObject({ burst: true });
    expect(events.find((e) => e.event === 'clone.assigned' && e.fields?.jobId === 'e')?.fields).toMatchObject({ burst: true, freeMiB: 30_000 });
    free = 10_000;
    const r = await assign('f');
    expect(r).toMatchObject({ ok: false, code: 'no-memory', error: expect.stringMatching(/10000 MiB free/) });
    expect(s.status()).toMatchObject({ usedSlots: 5, burstUsed: 1, burstFreeSlots: 0 });
    free = 20_000;
    await settle();
    for (const j of ['f', 'g', 'h']) expect(await assign(j)).toMatchObject({ ok: true });
    expect(await assign('i')).toMatchObject({ ok: false, code: 'full' });
    expect(s.status()).toMatchObject({ usedSlots: 8, burstUsed: 4, freeSlots: 0, burstFreeSlots: 0 });
    expect(await s.drain(1000, true)).toBe(true);
  });

  it('counts a start reserve for clones not running yet', async () => {
    const { s } = await service({ hang: true, freeMiB: () => 13_000, env: { OC_CI_SLOTS: '1', OC_CI_BURST_SLOTS: '3' } });
    s.assign('a', '2x8', JIT);
    // 'a' and 'b' are restoring: a burst job then needs the threshold and two start reserves.
    expect(s.status().burstNeedMiB).toBe(10240 + 2048);
    s.assign('b', '2x8', JIT);
    expect(s.status().burstNeedMiB).toBe(10240 + 2 * 2048);
    expect(() => s.assign('c', '2x8', JIT)).toThrow(/under the 14336 MiB/);
    await settle();
    expect(() => s.assign('c', '2x8', JIT)).not.toThrow();
    await s.drain(1000, true);
  });

  it('refuses a size its golden does not serve', async () => {
    const { s } = await service();
    expect(() => s.assign('j', '4x16', JIT)).toThrow(/does not serve 4x16/);
  });

  it('drain without cancel waits, and reports a timeout', async () => {
    const { s } = await service({ hang: true });
    s.assign('j', '2x8', JIT);
    await settle();
    expect(await s.drain(30)).toBe(false);
    expect(s.status().clones).toHaveLength(1);
    expect(await s.drain(1000, true)).toBe(true);
  });

  it('answers over the socket', async () => {
    const { s, log } = await service();
    const sock = path.join(await mkdtemp(path.join(tmpdir(), 'oc-ci-ctl-')), 'control.sock');
    const server = serveControl(sock, s, log);
    await new Promise((r) => server.once('listening', r));
    try {
      expect(await askCi({ op: 'health' }, sock, 2000)).toMatchObject({ ok: true, ready: true });
      expect(await askCi({ op: 'assign', jobId: 'j', size: '2x8', jitConfig: JIT }, sock, 2000)).toMatchObject({ ok: true });
    } finally {
      server.close();
    }
  });
});
