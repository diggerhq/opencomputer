import { describe, expect, it } from 'vitest';
import type { CiRequest, CiResponse } from '../ci-protocol.js';
import type { HostToGatewayCi } from '../protocol.js';
import { ciLink } from './ci-link.js';

const JIT = 'c2VjcmV0LWppdA==';
const settle = () => new Promise((r) => setTimeout(r, 0));

function link(answer: (req: CiRequest) => Promise<CiResponse>) {
  const asked: CiRequest[] = [];
  const sent: HostToGatewayCi[] = [];
  const wants: string[] = [];
  const l = ciLink({ ask: (req) => (asked.push(req), answer(req)), send: (m) => sent.push(m), want: (s) => wants.push(s) });
  return { l, asked, sent, wants };
}

describe('ciLink', () => {
  it('passes an assign to oc-ci and answers with its index, the reason of a reject too', async () => {
    const { l, asked, sent } = link(async () => ({ ok: true, index: 1 }));
    expect(l.onGateway({ t: 'ci-assign', id: 'a1', jobId: '42', size: '2x8', jitConfig: JIT })).toBe(true);
    expect(l.onGateway({ t: 'ci-assign', id: 'a2', jobId: '43', size: '2x8', jitConfig: JIT, reject: 'Not on Max' })).toBe(true);
    await settle();
    expect(asked).toEqual([
      { op: 'assign', jobId: '42', size: '2x8', jitConfig: JIT },
      { op: 'assign', jobId: '43', size: '2x8', jitConfig: JIT, reject: 'Not on Max' },
    ]);
    expect(sent).toEqual([
      { t: 'ci-result', id: 'a1', ok: true, index: 1 },
      { t: 'ci-result', id: 'a2', ok: true, index: 1 },
    ]);
    expect(JSON.stringify(sent)).not.toContain(JIT);
  });

  it("answers oc-ci's refusal with its code, and an unreachable oc-ci as unavailable", async () => {
    const full = link(async () => ({ ok: false, error: 'no slot', code: 'full' }));
    full.l.onGateway({ t: 'ci-assign', id: 'a', jobId: '1', size: '4x16', jitConfig: JIT });
    const down = link(async () => {
      throw new Error('connect ENOENT /run/oc-ci/control.sock');
    });
    down.l.onGateway({ t: 'ci-status', id: 's' });
    await settle();
    expect(full.sent).toEqual([{ t: 'ci-result', id: 'a', ok: false, code: 'full', error: 'no slot' }]);
    expect(down.sent).toEqual([{ t: 'ci-result', id: 's', ok: false, code: 'unavailable', error: expect.stringContaining('ENOENT') }]);
  });

  it('answers status and drain', async () => {
    const { l, asked, sent } = link(async (req) => (req.op === 'status' ? { ok: true, ready: true, slots: 4, freeSlots: 3 } : { ok: true, drained: true }));
    l.onGateway({ t: 'ci-status', id: 's' });
    l.onGateway({ t: 'ci-drain', id: 'd', cancel: true });
    await settle();
    expect(asked).toEqual([{ op: 'status' }, { op: 'drain', cancel: true }]);
    expect(sent).toEqual([
      { t: 'ci-result', id: 's', ok: true, status: { ready: true, slots: 4, freeSlots: 3 } },
      { t: 'ci-result', id: 'd', ok: true, drained: true },
    ]);
  });

  it('writes the wanted state once per change, and leaves other frames alone', () => {
    const { l, wants } = link(async () => ({ ok: true }));
    l.onGateway({ t: 'ci-marker', enabled: true });
    l.onGateway({ t: 'ci-marker', enabled: true });
    l.onGateway({ t: 'ci-marker', enabled: false });
    expect(wants).toEqual(['on', 'off']);
    expect(l.onGateway({ t: 'people', people: [] })).toBe(false);
  });
});
