import { describe, expect, it } from 'vitest';
import { CloudError } from './cloud.js';
import { LIST_PAGE, listRow, reachTools } from './reach-tools.js';
import type { CloudCall } from './cloud.js';
import type { Work } from './work.js';

const ME = 'cs_0000000000000001';
const KID = 'cs_0000000000000002';
const UP = 'cs_0000000000000003';

function rig(answers: (method: string, path: string, o?: CloudCall) => unknown = () => ({})) {
  const calls: Array<{ method: string; path: string; o?: CloudCall }> = [];
  const w: Work = {
    api: { call: async (method, path, o) => (calls.push({ method, path, o }), answers(method, path, o)) },
    session: () => ({ id: ME }),
    role: () => null,
  };
  const tools = Object.fromEntries(reachTools(w).map((t) => [t.name, t]));
  return { tools, calls };
}

const text = (r: { content: Array<{ text: string }> }) => r.content[0]!.text;
const overview = { threads: [{ id: ME, title: 'Fix login', parentSession: UP, mark: 'working' }, { id: KID, title: 'Cookie', parentSession: ME, mark: 'idle' }] };

describe('list_work', () => {
  it('gives one compact line a thread: id, state, title, parent, needs and results, in the shape before 026 or after', () => {
    expect(listRow({ id: KID, title: 'Cookie', parentSession: ME, mark: 'needs you', attention: 'Which domain?', results: [{}] }, ME)).toBe(
      `${KID}  [needs you]  "Cookie"  under ${ME} (you)  needs: "Which domain?"  1 result`,
    );
    expect(listRow({ id: ME, title: 'Fix login', parent: null, state: 'working', needs: [{ id: 'nd_1', what: 'Ship?' }, { id: 'nd_2', what: 'Which?' }] }, ME)).toBe(
      `${ME}  [working]  "Fix login"  (this thread)  needs: nd_1 "Ship?"; nd_2 "Which?"`,
    );
  });

  it(`pages by ${LIST_PAGE}`, async () => {
    const threads = Array.from({ length: LIST_PAGE + 5 }, (_, i) => ({ id: `cs_${String(i).padStart(16, '0')}`, title: `T${i}` }));
    const t = rig(() => ({ threads }));
    const first = text(await t.tools.list_work!.handler({}));
    expect(first.split('\n')[0]).toBe(`Threads 1-${LIST_PAGE} of ${LIST_PAGE + 5}; page 2 has more.`);
    expect(first.split('\n')).toHaveLength(LIST_PAGE + 1);
    expect(text(await t.tools.list_work!.handler({ page: 2 })).split('\n')).toHaveLength(6);
    expect(text(await t.tools.list_work!.handler({ page: 3 }))).toBe(`No page 3: ${LIST_PAGE + 5} threads, 2 pages.`);
  });
});

describe('tell_thread', () => {
  it('steers a thread under the caller, and queues to its parent', async () => {
    const t = rig((method) => (method === 'GET' ? overview : {}));
    expect(text(await t.tools.tell_thread!.handler({ thread: KID, message: 'Use the new cookie name.' }, { id: 'toolu_1' }))).toBe(`Told ${KID}.`);
    expect(text(await t.tools.tell_thread!.handler({ thread: UP, message: 'Found the cause.' }, { id: 'toolu_2' }))).toBe(`Told ${UP}, the thread you are under.`);
    const posts = t.calls.filter((c) => c.method === 'POST');
    expect(posts).toMatchObject([
      { path: `/sessions/${KID}/turns`, o: { body: { input: 'Use the new cookie name.', ifBusy: 'steer' }, key: 'toolu_1' } },
      { path: `/sessions/${UP}/turns`, o: { body: { input: 'Found the cause.', ifBusy: 'queue' }, key: 'toolu_2' } },
    ]);
  });
});

describe('place_thread and rename', () => {
  it('move the caller or a thread under it by parent, to the top with "top"', async () => {
    const t = rig();
    expect(text(await t.tools.place_thread!.handler({ under: UP }, { id: 'toolu_1' }))).toBe(`Moved ${ME} under ${UP}.`);
    expect(text(await t.tools.place_thread!.handler({ thread: KID, under: 'top' }, { id: 'toolu_2' }))).toBe(`Moved ${KID} to the top level.`);
    await t.tools.rename!.handler({ title: 'Fix the login redirect' }, { id: 'toolu_3' });
    await t.tools.rename!.handler({ thread: KID, title: 'Rename the cookie' }, { id: 'toolu_4' });
    expect(t.calls).toMatchObject([
      { method: 'PUT', path: `/work/threads/${ME}/track`, o: { body: { parent: UP } } },
      { method: 'PUT', path: `/work/threads/${KID}/track`, o: { body: { parent: null } } },
      { method: 'PUT', path: `/work/threads/${ME}/title`, o: { body: { title: 'Fix the login redirect' } } },
      { method: 'PUT', path: `/work/threads/${KID}/title`, o: { body: { title: 'Rename the cookie' } } },
    ]);
  });

  it("proposes a move a person's placing stands in the way of; tells a cycle as refused", async () => {
    const t = rig((_method, path, o) => {
      if (path.endsWith('/track')) throw (o?.body as { parent?: string } | undefined)?.parent === KID ? new CloudError(409, 'refused', 'cycle', 'cycle') : new CloudError(409, 'refused', 'placed by a person', 'user_set');
      return {};
    });
    expect(text(await t.tools.place_thread!.handler({ thread: KID, under: UP }, { id: 'toolu_5' }))).toBe(`Proposed to the person: move ${KID} under ${UP}. It moves when they accept.`);
    expect(t.calls.at(-1)).toMatchObject({ method: 'POST', path: '/work/proposals', o: { body: { kind: 'move', target: KID, args: { parent: UP } }, key: 'toolu_5:propose' } });
    const r = await t.tools.place_thread!.handler({ under: KID }, { id: 'toolu_6' });
    expect(r).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('cycle') }] });
  });
});
