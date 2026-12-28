// Reject clones (work 168 PR 4): a job the router fails runs only the guest's `reject`, never `run`,
// takes no slot units, and has an index of its own the reaper leaves alone.
import { describe, expect, it, vi } from 'vitest';
import { REJECT_INDEX_BASE } from '../ci-protocol.js';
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

describe('reject clones', () => {
  it('send the guest reject with the reason, never run, and hold no slot', async () => {
    const { s, log, guests } = await service();
    expect(await handle({ op: 'assign', jobId: 'r1', size: '8x32', jitConfig: JIT, reject: WHY }, s, log)).toEqual({ ok: true, index: REJECT_INDEX_BASE });
    expect(s.status().freeSlots).toBe(4);
    await vi.waitFor(() => expect(s.status().recent[0]).toMatchObject({ jobId: 'r1', reject: true, size: '2x8', state: 'done' }));
    expect(guests[0]?.sent.map((m) => m.op)).toEqual(['prep', 'reject']);
    expect(guests[0]?.sent[1]).toEqual({ op: 'reject', jitConfig: JIT, message: WHY });
  });
});
