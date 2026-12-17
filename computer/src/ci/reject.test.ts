// Reject clones (work 168 PR 4): a job the router fails runs only the guest's `reject`, never `run`,
// takes no slot units, and has an index of its own the reaper leaves alone.
import { describe, expect, it } from 'vitest';
import { MAX_REJECTS, REJECT_INDEX_BASE, isRejectMessage } from '../ci-protocol.js';
import { handle } from './control.js';
import { CiService } from './service.js';
import { FakeGuest, fakeExec, golden, memLog, tmpConfig } from './test-fakes.js';

const JIT = 'c2VjcmV0LWppdA==';
const WHY = 'CI on OpenComputer needs the Max plan.\nUpgrade: https://opencomputer.dev/billing';

async function service(hang = false, meta: object = {}) {
  const config = await tmpConfig();
  const { exec, lines } = fakeExec();
  const { log } = memLog();
  const guests: FakeGuest[] = [];
  const s = new CiService({
    config,
    exec,
    log,
    reach: async () => {
      const g = new FakeGuest({ run: hang ? ['hang'] : [{ t: 'exit', code: 0 }] });
      guests.push(g);
      return g.conn();
    },
    loadGolden: async () => golden(config.root, meta),
  });
  await s.reload();
  return { s, log, lines, guests };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

describe('reject clones', () => {
  it('send the guest reject with the reason, never run, and hold no slot', async () => {
    const { s, log, guests } = await service();
    expect(await handle({ op: 'assign', jobId: 'r1', size: '8x32', jitConfig: JIT, reject: WHY }, s, log)).toEqual({ ok: true, index: REJECT_INDEX_BASE });
    expect(s.status().freeSlots).toBe(4);
    await settle();
    expect(guests[0]?.sent.map((m) => m.op)).toEqual(['prep', 'reject']);
    expect(guests[0]?.sent[1]).toEqual({ op: 'reject', jitConfig: JIT, message: WHY });
    expect(s.status().recent[0]).toMatchObject({ jobId: 'r1', reject: true, size: '2x8', state: 'done' });
  });

  it('restore the golden at its own size, whatever size the job asked for', async () => {
    const { s, lines } = await service(false, { hotplug: { maxCpus: 8, maxMemoryMiB: 32768 } });
    s.assign('r1', '8x32', JIT, WHY);
    await settle();
    expect(lines.find((l) => l.includes(' start '))).toMatch(new RegExp(`start ${REJECT_INDEX_BASE} g1 8192 `));
    expect(lines.some((l) => l.includes('resize'))).toBe(false);
  });

  it('are bounded, refuse a duplicate of a live job, and are live to the reaper', async () => {
    const { s } = await service(true);
    s.assign('j1', '2x8', JIT);
    expect(() => s.assign('j1', '2x8', JIT, WHY)).toThrow(/already running/);
    for (let i = 0; i < MAX_REJECTS; i++) s.assign(`r${i}`, '2x8', JIT, WHY);
    expect(() => s.assign('r-extra', '2x8', JIT, WHY)).toThrow(/rejects are running/);
    expect([...s.live()].sort((a, b) => a - b)).toEqual([0, ...Array.from({ length: MAX_REJECTS }, (_, i) => REJECT_INDEX_BASE + i)]);
    // The slots are untouched: three 2x8 jobs still fit.
    expect(s.status().freeSlots).toBe(3);
    expect(await s.drain(1000, true)).toBe(true);
    expect(s.live().size).toBe(0);
  });

  it('take only a printable reason', async () => {
    const { s, log } = await service();
    expect(await handle({ op: 'assign', jobId: 'r', size: '2x8', jitConfig: JIT, reject: '' }, s, log)).toMatchObject({ ok: false, code: 'bad-request' });
    expect(await handle({ op: 'assign', jobId: 'r', size: '2x8', jitConfig: JIT, reject: 'a\u0000b' }, s, log)).toMatchObject({ ok: false, code: 'bad-request' });
    expect(await handle({ op: 'assign', jobId: 'r', size: '2x8', jitConfig: JIT, reject: 'x'.repeat(2001) }, s, log)).toMatchObject({ ok: false, code: 'bad-request' });
    expect(isRejectMessage(WHY)).toBe(true);
  });
});
