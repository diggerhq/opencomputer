import { describe, expect, it } from 'vitest';
import type { PartSpec } from '../protocol.js';
import { AR, AREA, byName, CALL, CS, fakeOrg, HELPER, WK, WORK } from './org-fake.js';
import { invoke } from './tool.js';
import { calvinTools } from './tools.js';
import type { Work } from './work.js';

const TID = 'trk_0000000000000001';

/** The whole tool list, as a harness serves it, for a session of `part` (null: none); `api` records what today's tools call. */
function rig(part: PartSpec | null, o: { slack?: boolean; role?: unknown } = {}) {
  const api: Array<{ method: string; path: string; body?: unknown }> = [];
  const { org, calls } = fakeOrg();
  const w: Work = {
    api: { call: async (method, path, c) => (api.push({ method, path, body: (c as { body?: unknown } | undefined)?.body }), { protocol: 1, value: {} }) },
    session: () => ({ id: CS, part, role: (o.role ?? null) as never, ...(o.slack ? { slackThread: 'T1:C1:1.0' } : {}) }),
    turn: () => 'turn_1',
    org,
  };
  const list = calvinTools(() => '/w', { work: w } as never, (async () => ({})) as never, (async () => ({})) as never);
  const tools = byName(list);
  const run = async (name: string, input: unknown = {}) => {
    const r = await invoke(tools[name], input, CALL);
    return { text: r.content[0].text, failed: !!r.isError };
  };
  return { list, tools, run, api, org: calls };
}

const OLD = ['start_thread', 'read_thread', 'post_thread', 'list_work', 'track_this', 'start_track', 'place_thread', 'mark_ready', 'need_you', 'propose_done', 'add_result', 'review_summary', 'tell_track', 'rename', 'tell_thread', 'stop_thread', 'set_stand', 'doc_read', 'doc_edit'];
const NEW = ['report', 'finish', 'decided', 'ask', 'withdraw', 'start_work', 'start_session', 'tell', 'move', 'stop', 'hold_to', 'notes_read', 'notes_edit'];
const LOADED = ['report', 'finish', 'ask', 'withdraw', 'decided', 'add_result', 'start_work', 'start_session', 'tell', 'list_work', 'read_thread'];

describe('one tool list for a session with a part and one without', () => {
  it("today's names and the tools of areas and work are all listed, each once; the eleven are always loaded", () => {
    const { list, tools } = rig(null);
    const names = list.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of [...OLD, ...NEW]) expect(names, n).toContain(n);
    for (const n of LOADED) expect(tools[n].alwaysLoad, n).toBe(true);
    for (const n of ['move', 'stop', 'hold_to', 'notes_read', 'notes_edit']) expect(tools[n].alwaysLoad, n).toBeFalsy();
  });

  it("with no part, today's tools run as they did and call today's routes; Org's new client is never called", async () => {
    const t = rig(null, { role: { name: 'track', trackId: TID } });
    expect((await t.run('set_stand', { stand: 'Waiting on you.' })).text).toBe('Set.');
    expect((await t.run('mark_ready', { what: 'The fix is up' })).failed).toBe(false);
    expect((await t.run('add_result', { kind: 'pr', ref: 'https://github.com/a/b/pull/1', title: 'Fix' })).failed).toBe(false);
    expect((await t.run('list_work')).failed).toBe(false);
    expect((await t.run('rename', { name: 'Billing' })).failed).toBe(false);
    expect(t.api.map((c) => `${c.method} ${c.path.replace(/res_\w+/, 'res_…')}`)).toEqual([
      `PUT /work/tracks/${TID}/stand`,
      `PUT /work/threads/${CS}/ready`,
      'PUT /work/results/res_…',
      'GET /work/overview',
      `PUT /work/tracks/${TID}/name`,
    ]);
    expect(t.org).toEqual([]);
  });

  it('with no part, a name both lists have is held to the schema it had', async () => {
    const t = rig(null);
    const r = await t.run('add_result', { kind: 'table', ref: 'out.csv', title: 'Rows' });
    expect(r.failed).toBe(true);
    expect(r.text).toContain('Invalid arguments for tool add_result');
    expect(t.api).toEqual([]);
    expect(t.org).toEqual([]);
  });

  it('with no part, the tools of areas and work are refused and nothing is called', async () => {
    const t = rig(null);
    const r = await t.run('report', { stands: 'x', next: null, hear_next: null, wait: null });
    expect(r).toEqual({ text: 'report is for a session of an area or of a piece of work, and this session is neither. Nothing was done.', failed: true });
    expect([t.api, t.org]).toEqual([[], []]);
  });

  it("with a part, a name both lists have runs the new body against Org's client", async () => {
    const t = rig(WORK);
    expect((await t.run('add_result', { kind: 'table', ref: 'out.csv', title: 'Rows' })).failed).toBe(false);
    expect((await t.run('rename', { name: 'Fix the rounding, twice' })).text).toBe(`Renamed the work ${WK}.`);
    expect(t.org.map((c) => c.method)).toEqual(['addResult', 'rename']);
    expect(t.api).toEqual([]);
  });

  it('with a part, a tool of tracks and threads is refused with the tool that replaced it, and nothing is called', async () => {
    const work = rig(WORK);
    expect((await work.run('mark_ready', { what: 'done' })).text).toBe('mark_ready is not for a session of an area or of work. Use finish when the work is finished, or report to say where it stands. Nothing was done.');
    expect((await work.run('need_you', { what: 'look' })).text).toContain('Use ask.');
    expect((await work.run('start_thread', { task: 'Dig into the logs' })).text).toContain('Use start_session.');
    expect((await work.run('doc_edit', { old: '', new: 'x' })).text).toContain(`notes_edit is for the area's session. Tell it (${AR}) what should change.`);
    const area = rig(AREA);
    expect((await area.run('start_track', { name: 'Ops', message: 'Set it up' })).text).toContain('Use start_work.');
    expect((await area.run('set_stand', { stand: 'x' })).text).toContain('An area has a held-to line (hold_to) and notes (notes_edit).');
    expect((await area.run('tell_thread', { thread: CS, message: 'go on' })).text).toContain('Use tell, with the id of the area (ar_…), the work (wk_…) or the session (cs_…).');
    const helper = rig(HELPER);
    expect((await helper.run('need_you', { what: 'look' })).text).toContain('A helper does not ask the person.');
    for (const r of [work, area, helper]) expect([r.api, r.org]).toEqual([[], []]);
  });

  it('post_thread and post_card: a session with a part and no Slack surface is told it is not connected; one with no part is answered as before', async () => {
    const t = rig(WORK);
    const card = { spec: { root: 'r', elements: { r: { type: 'Text', props: { text: 'x' }, children: [] } } } };
    expect(await t.run('post_card', card)).toEqual({ text: 'This session is not connected to Slack.', failed: true });
    expect(await t.run('post_thread', { thread: 'https://x.slack.com/archives/C1/p1700000000000100', text: 'hi' })).toEqual({ text: 'This session is not connected to Slack.', failed: true });
    const none = rig(null);
    expect((await none.run('post_thread', { thread: 'https://x.slack.com/archives/C1/p1700000000000100', text: 'hi' })).text).toBe('not posted: only a session started in Slack posts to a Slack thread');
  });
});
