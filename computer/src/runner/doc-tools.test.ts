import { describe, expect, it } from 'vitest';
import { CloudError } from './cloud.js';
import { docTools } from './doc-tools.js';
import type { Work, WorkSession } from './work.js';

const SID = 'cs_0000000000000001';
const TID = 'trk_0000000000000001';

function rig(answers: (method: string, path: string, o: any) => unknown, session: WorkSession = { id: SID }) {
  const calls: Array<{ method: string; path: string; o: any }> = [];
  const w: Work = {
    api: { call: async (method, path, o) => (calls.push({ method, path, o }), answers(method, path, o)) },
    session: () => session,
    role: () => null,
  };
  const tools = Object.fromEntries(docTools(w).map((t) => [t.name, t]));
  return { tools, calls };
}

describe('the Doc tools', () => {
  it("read the Doc by the caller's own thread, empty at revision 0, and edit it at once by the thread", async () => {
    const t = rig((method, path) => {
      if (method === 'GET' && path === `/work/threads/${SID}/doc`) return { protocol: 1, doc: { kind: 'doc', id: SID, rev: 0, text: '', spans: [] } };
      if (method === 'PUT' && path === `/work/threads/${SID}/doc`) return { protocol: 1, value: { rev: 1 } };
      throw new Error(`unexpected ${method} ${path}`);
    });
    const read = await t.tools.doc_read!.handler({});
    expect(read.isError).toBeUndefined();
    expect(read.content[0].text).toBe('Revision 0.\n---\n');
    const edit = await t.tools.doc_edit!.handler({ old: '', new: '# Plan' }, { id: 'toolu_1' } as never);
    expect(edit.content[0].text).toBe('Saved revision 1.');
    expect(t.calls[1]).toMatchObject({ method: 'PUT', path: `/work/threads/${SID}/doc`, o: { body: { baseRev: 0, text: '# Plan' }, key: 'toolu_1' } });
  });

  it("on a server that keys Docs by track, a track's own session reads and saves through its track", async () => {
    const t = rig(
      (method, path) => {
        if (path === `/work/threads/${SID}/doc`) throw new CloudError(404, 'not_found', 'No such route.');
        if (method === 'GET' && path === `/work/tracks/${TID}/doc`) return { doc: { rev: 2, text: 'Goal', spans: [] } };
        if (method === 'PUT' && path === `/work/tracks/${TID}/doc`) return { value: { rev: 3 } };
        throw new Error(`unexpected ${method} ${path}`);
      },
      { id: SID, role: { name: 'track', trackId: TID } as never },
    );
    expect((await t.tools.doc_edit!.handler({ old: 'Goal', new: 'Goal: ship' }, { id: 'toolu_2' } as never)).content[0].text).toBe('Saved revision 3.');
    expect(t.calls.at(-1)).toMatchObject({ method: 'PUT', path: `/work/tracks/${TID}/doc`, o: { body: { baseRev: 2, text: 'Goal: ship' } } });
  });

  it('tells a change to a person\'s lines as proposed, and reads again after a conflict', async () => {
    let saves = 0;
    const t = rig((method) => {
      if (method === 'GET') return { doc: { rev: 4, text: 'a\nb', spans: [{ from: 0, to: 1, by: 'usr_ann' }] } };
      saves++;
      throw saves === 1 ? new CloudError(409, 'refused', 'proposed', 'proposed') : new CloudError(409, 'conflict', 'changed');
    });
    expect((await t.tools.doc_read!.handler({})).content[0].text).toContain('lines 0-1 by usr_ann');
    expect((await t.tools.doc_edit!.handler({ old: 'a', new: 'A' })).content[0].text).toMatch(/proposed to them/);
    const r = await t.tools.doc_edit!.handler({ old: 'b', new: 'B' });
    expect(r).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('doc_read it again') }] });
  });
});
