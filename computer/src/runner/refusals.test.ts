// What an agent reads when Org refuses a write of its: each reason in words that say what to do instead, and
// anything that is no refusal of Org's as it came, so a server that lacks a route is not told as a rule.

import { describe, expect, it } from 'vitest';
import { cloudApi } from './cloud.js';
import { docTools } from './doc-tools.js';
import { pageTools } from './page-tools.js';
import { reachTools } from './reach-tools.js';
import { invoke } from './tool.js';
import { workTools } from './work-tools.js';
import type { Work } from './work.js';

const ME = 'cs_0000000000000001';
const OTHER = 'cs_0000000000000002';

/** A tool's answer when the API refuses every write with `error`, as the edge sends it. */
async function answered(name: string, args: unknown, status: number, error: Record<string, unknown>): Promise<string> {
  const reply = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code });
  const w: Work = {
    api: cloudApi({
      key: async () => ({ token: 't', apiUrl: 'https://api.test' }) as never,
      fetch: async (_url, init) => ((init?.method ?? 'GET') === 'GET' ? reply(200, { doc: { rev: 1, text: 'One' }, rev: 1, text: 'One', threads: [] }) : reply(status, { error })),
    }),
    session: () => ({ id: ME }),
    role: () => null,
  };
  const tool = [...reachTools(w), ...workTools(w), ...docTools(w), ...pageTools(w)].find((t) => t.name === name)!;
  const r = await invoke(tool, args, { id: 'toolu_1' });
  expect(r.isError).toBe(true);
  return r.content[0]!.text!;
}

const done = { thread: OTHER, outcome: 'Shipped' };
const refused = (reason: string) => ({ code: 'refused', message: 'Refused: refused.', reason });

describe('tell_thread to the thread above', () => {
  it.each([
    ['conversation', 'steer'],
    ['thread', 'queue'],
    ['self', 'queue'],
  ] as const)('from a %s: %s', async (is, ifBusy) => {
    const sent: unknown[] = [];
    const call = async (method: string, _path: string, opts?: { body?: unknown }) => (method === 'POST' ? (sent.push(opts?.body), {}) : { threads: [{ id: ME, parent: OTHER }], hasMore: false });
    const w = { api: { call }, session: () => ({ id: ME }), role: () => null } as unknown as Work;
    const tool = reachTools(w, { is }).find((t) => t.name === 'tell_thread')!;
    expect((await invoke(tool, { thread: OTHER, message: 'May I?' }, { id: 'toolu_1' })).isError).toBeFalsy();
    expect(sent).toEqual([{ input: 'May I?', ifBusy }]);
  });
});

describe('a refusal, in words', () => {
  it.each([
    ['set_bot', { bot: true }, 'not_top', /start_thread and under: "top", then call set_bot with its id/],
    ['set_bot', { bot: true }, 'user_set', /a person made this an ordinary thread, .*ask them/],
    ['set_bot', { bot: false }, 'user_set', /a person made this a bot, .*ask them/],
    ['mark_done', done, 'user_set', /theirs to mark Done/],
    ['mark_done', done, 'scheduled', /end the schedule first/],
    ['mark_done', done, 'waits_on_them', /waits on the person/],
    ['mark_done', done, 'working', /still at work/],
    ['propose_done', { outcome: 'Shipped' }, 'is_bot', /say what you did in your reply/],
    ['doc_edit', { old: 'One', new: 'Two' }, 'doc_read_only', /bot's own thread.*tell_thread/],
  ])('%s %o: %s', async (name, args, reason, words) => {
    expect(await answered(name, args, 409, refused(reason))).toMatch(words);
  });

  it('names what it is about', async () => {
    expect(await answered('page_edit', { items: [{ id: 'res_1', visible: false }] }, 409, { ...refused('not_on_page'), items: ['res_1'] })).toMatch(/page_read lists what is: res_1\. Nothing was changed\./);
  });

  it('a 404 of Org\'s is told as its rule, one for a route the server does not have as it came', async () => {
    expect(await answered('mark_done', done, 404, { code: 'not_found', message: 'Refused: not_found.', reason: 'not_found' })).toMatch(/not a bot.*has that id.*not directly under you/);
    for (const [name, args] of [['mark_done', done], ['set_bot', { bot: true }]] as const) {
      expect(await answered(name, args, 404, { code: 'not_found', message: 'No such route.' })).toMatch(/No such route\. \(not_found\)/);
    }
  });

  it('a reason it has no words for is said as Org gave it', async () => {
    expect(await answered('mark_done', done, 409, refused('something_new'))).toMatch(/refused: something_new/);
  });
});
