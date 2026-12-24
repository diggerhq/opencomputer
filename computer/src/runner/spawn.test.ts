import { describe, expect, it } from 'vitest';
import { CloudError } from './cloud.js';
import { startKey, startThreadTool } from './spawn.js';
import type { CloudCall } from './cloud.js';
import type { Work } from './work.js';

const ME = 'cs_0000000000000001';
const TOP = 'cs_0000000000000002';

type Body = Record<string, unknown>;

function rig(answer: (body: Body) => unknown = () => ({ session: { id: 'cs_0000000000000009' } })) {
  const calls: Array<{ path: string; o: CloudCall & { body: Body } }> = [];
  const w: Work = { api: { call: async (_m, path, o) => (calls.push({ path, o: o as CloudCall & { body: Body } }), answer((o?.body ?? {}) as Body)) }, session: () => ({ id: ME }) };
  return { tool: startThreadTool(() => '/w', w), calls };
}
const text = (r: { content: Array<{ text: string }> }) => r.content[0]!.text;
/** Today's server: `parent` is an unknown field of `POST /sessions`. */
const before026 = (body: Body) => {
  if ('parent' in body) throw new CloudError(400, 'invalid_request', 'Unknown field parent.', undefined, { error: { code: 'invalid_request', field: 'parent' } });
  return { session: { id: 'cs_0000000000000009' } };
};

describe('start_thread', () => {
  it('starts under the caller by default, at the top with "top", or under a top-level thread', async () => {
    const t = rig();
    expect(text(await t.tool.handler({ task: 'Fix the cookie', name: 'Cookie fix' }, { id: 'toolu_1' }))).toBe('Started cs_0000000000000009.');
    expect(text(await t.tool.handler({ task: 'Fix the cookie', name: 'Cookie fix', under: 'top' }, { id: 'toolu_2' }))).toBe('Started cs_0000000000000009 at the top level.');
    expect(text(await t.tool.handler({ task: 'Fix the cookie', name: 'Cookie fix', under: TOP }, { id: 'toolu_3' }))).toBe(`Started cs_0000000000000009 under ${TOP}.`);
    expect(t.calls.map((c) => c.o.body.parent)).toEqual([ME, null, TOP]);
    expect(t.calls.map((c) => [c.o.body.title, c.o.body.input])).toEqual(Array(3).fill(['Cookie fix', 'Fix the cookie']));
  });

  it('has no count of its own: Org caps the threads an agent starts', async () => {
    const t = rig();
    for (let i = 0; i < 12; i++) expect((await t.tool.handler({ task: `Task ${i}`, name: `Job ${i}` }, { id: `toolu_${i}` })).isError).toBeUndefined();
  });

  it('on a server that takes no `parent`, starts under the caller as it did, and says `under` is not taken yet', async () => {
    const t = rig(before026);
    expect(text(await t.tool.handler({ task: 'Fix the cookie', name: 'Cookie fix' }, { id: 'toolu_1' }))).toBe('Started cs_0000000000000009.');
    const key = startKey(ME, ME, 'Fix the cookie', 'Cookie fix');
    expect(t.calls.map((c) => [c.o.body.parent, c.o.key])).toEqual([[ME, key], [undefined, `${key}:unparented`]]);
    const r = await t.tool.handler({ task: 'Fix the cookie', name: 'Cookie fix', under: 'top' }, { id: 'toolu_2' });
    expect(r).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('only under the caller') }] });
  });

  it('keys a start on what it starts, so a second call for the same thread gets the first, and says so', async () => {
    const seen = new Set<string>();
    const t = rig();
    t.tool = startThreadTool(() => '/w', {
      api: { call: async (_m, path, o) => (t.calls.push({ path, o: o as CloudCall & { body: Body } }), seen.has(o!.key!) ? { session: { id: 'cs_0000000000000009' }, duplicate: true } : (seen.add(o!.key!), { session: { id: 'cs_0000000000000009' } })) },
      session: () => ({ id: ME }),
    });
    expect(text(await t.tool.handler({ task: 'Fix the cookie', name: 'Cookie fix' }, { id: 'toolu_1' }))).toBe('Started cs_0000000000000009.');
    expect(text(await t.tool.handler({ task: 'Fix the cookie', name: 'Cookie fix' }, { id: 'toolu_2' }))).toBe('Already started cs_0000000000000009; no new thread.');
    await t.tool.handler({ task: 'Fix the cookie', name: 'Cookie fix', under: 'top' }, { id: 'toolu_3' });
    await t.tool.handler({ task: 'Fix the cookie twice', name: 'Cookie fix' }, { id: 'toolu_4' });
    const keys = t.calls.map((c) => c.o.key);
    expect(keys[0]).toBe(keys[1]);
    expect(new Set([keys[0], keys[2], keys[3]]).size).toBe(3);
  });
});
