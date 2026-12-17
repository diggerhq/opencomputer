import { describe, expect, it } from 'vitest';
import type { CloudApi } from './cloud.js';
import { orgClient } from './org.js';

const AR = 'ar_0000000000000001';
const WK = 'wk_0000000000000001';
const CS = 'cs_0000000000000002';
const ASK = 'ask_0000000000000001';
const RES = 'res_0000000000000001';

function rig(answer: (method: string, path: string) => unknown = () => ({ protocol: 1, version: 7 })) {
  const calls: Array<[string, string, unknown]> = [];
  const api: CloudApi = { call: async (method, path, o) => (calls.push([method, path, o]), answer(method, path)) };
  return { org: orgClient(api, () => 'turn_9'), calls };
}

describe('the Org client', () => {
  it('calls the routes of design 025 section 8.4, each write with its key and every call with the turn', async () => {
    const { org, calls } = rig();
    await org.overview({ area: AR, state: 'yours', limit: 10 });
    await org.report(WK, { stands: 'S', next: null, hearNextAt: null, wait: null }, 'k1');
    await org.finish(WK, { line: 'Done', result: RES }, 'k2');
    await org.decided(WK, { line: 'L', why: 'W' }, 'k3');
    await org.move(WK, { areaId: AR }, 'k4');
    await org.rename(AR, 'A', 'k5');
    await org.rename(WK, 'B', 'k6');
    await org.rename(CS, 'C', 'k7');
    await org.holdTo(AR, { heldTo: 'H' }, 'k8');
    await org.ask(ASK, { kind: 'provide', line: 'L', why: 'W', accepts: 'text' }, 'k9');
    await org.withdraw(ASK, { why: 'W' }, 'k10');
    await org.startWork({ areaId: AR, workId: WK, brief: 'Do it', said: { session: CS, turn: 'turn_9' } }, 'k11');
    await org.startSession({ sid: CS, parent: 'cs_0000000000000001', task: 'Look' }, 'k12');
    await org.stop(WK, {}, 'k13');
    await org.tell({ id: 'k14', to: AR, text: 'T', handOn: true, said: { session: CS, turn: 'turn_9' } }, 'k14');
    await org.notes(AR);
    await org.saveNotes(AR, { baseRev: 2, text: 'N' }, 'k15');
    await org.addResult(RES, { sid: CS, kind: 'page', ref: 'https://x', title: 'X' }, 'k16');
    const turn = 'turn_9';
    expect(calls).toEqual([
      ['GET', '/work/overview', { query: { area: AR, state: 'yours', limit: 10 }, turn }],
      ['PUT', `/work/items/${WK}/standing`, { body: { stands: 'S', next: null, hearNextAt: null, wait: null }, key: 'k1', turn }],
      ['POST', `/work/items/${WK}/finish`, { body: { line: 'Done', result: RES }, key: 'k2', turn }],
      ['POST', `/work/items/${WK}/decisions`, { body: { line: 'L', why: 'W' }, key: 'k3', turn }],
      ['PUT', `/work/items/${WK}/area`, { body: { areaId: AR }, key: 'k4', turn }],
      ['PUT', `/work/areas/${AR}/name`, { body: { name: 'A' }, key: 'k5', turn }],
      ['PUT', `/work/items/${WK}/title`, { body: { title: 'B' }, key: 'k6', turn }],
      ['PUT', `/work/sessions/${CS}/title`, { body: { title: 'C' }, key: 'k7', turn }],
      ['PUT', `/work/areas/${AR}/held-to`, { body: { heldTo: 'H' }, key: 'k8', turn }],
      ['PUT', `/work/asks/${ASK}`, { body: { kind: 'provide', line: 'L', why: 'W', accepts: 'text' }, key: 'k9', turn }],
      ['POST', `/work/asks/${ASK}/withdraw`, { body: { why: 'W' }, key: 'k10', turn }],
      ['POST', '/work/items', { body: { areaId: AR, workId: WK, brief: 'Do it', said: { session: CS, turn: 'turn_9' } }, key: 'k11', turn }],
      ['POST', '/work/sessions', { body: { sid: CS, parent: 'cs_0000000000000001', task: 'Look' }, key: 'k12', turn }],
      ['POST', `/work/sessions/${WK}/stop`, { body: {}, key: 'k13', turn }],
      ['POST', '/work/tell', { body: { id: 'k14', to: AR, text: 'T', handOn: true, said: { session: CS, turn: 'turn_9' } }, key: 'k14', turn }],
      ['GET', `/work/areas/${AR}/notes`, { turn }],
      ['PUT', `/work/areas/${AR}/notes`, { body: { baseRev: 2, text: 'N' }, key: 'k15', turn }],
      ['PUT', `/work/results/${RES}`, { body: { sid: CS, kind: 'page', ref: 'https://x', title: 'X' }, key: 'k16', turn }],
    ]);
  });

  it("answers a mutation's value, the notes row, and an empty overview for an empty reply", async () => {
    const { org } = rig((method, path) => {
      if (path.endsWith('/notes') && method === 'GET') return { protocol: 1, notes: { rev: 3, text: 'T', spans: [{ from: 1, to: 2, by: 'usr_1' }] } };
      if (path === '/work/overview') return null;
      if (path === '/work/tell') return { accepted: true, id: 'm', delivery: 'queued' };
      return { protocol: 1, version: 8, value: { open: 2, person: 'Sam' } };
    });
    expect(await org.ask(ASK, { kind: 'provide', line: 'L', why: 'W' }, 'k')).toEqual({ open: 2, person: 'Sam' });
    expect(await org.notes(AR)).toEqual({ rev: 3, text: 'T', spans: [{ from: 1, to: 2, by: 'usr_1' }] });
    expect(await org.overview()).toEqual({});
    expect((await org.tell({ id: 'm', to: AR, text: 'T' }, 'm')).delivery).toBe('queued');
  });

  it('sends no turn where the session has none to name', async () => {
    const calls: unknown[] = [];
    const org = orgClient({ call: async (...a) => (calls.push(a), {}) });
    await org.finish(WK, { line: 'Done' }, 'k');
    expect(calls).toEqual([['POST', `/work/items/${WK}/finish`, { body: { line: 'Done' }, key: 'k', turn: undefined }]]);
  });
});
