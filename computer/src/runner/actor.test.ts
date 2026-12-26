import { describe, expect, it, vi } from 'vitest';
import type { CloudCall } from './cloud.js';
import type { SessionHooks } from './session.js';

const started: { options: Record<string, unknown> }[] = [];
vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({ ...(await orig<object>()), query: (p: (typeof started)[number]) => (started.push(p), {}) }));

const { actorWork } = await import('./actor.js');
const { calvinTools } = await import('./tools.js');
const { invoke } = await import('./tool.js');
const { prefaced } = await import('./role-notes.js');
const { startHarness } = await import('./harness/claude/process.js');
const { codexKind } = await import('./harness/codex/index.js');
const { Inbox } = await import('./harness/claude/inbox.js');

const rig = (role: 'actor' | null, replies: Record<string, unknown> = {}) => {
  const calls: Array<{ method: string; path: string; body: unknown; key?: string }> = [];
  const hooks = {
    work: {
      api: { call: async (method: string, path: string, o?: CloudCall) => (calls.push({ method, path, body: o?.body, key: o?.key }), replies[`${method} ${path}${o?.query ? `?${new URLSearchParams(o.query as Record<string, string>)}` : ''}`] ?? {}) },
      session: () => ({ id: 'cs_0000000000000001', role: role && { name: role } }),
      role: () => role && { name: role },
    },
  } as unknown as SessionHooks;
  return { calls, hooks, tools: calvinTools(() => '/w', hooks, (async () => {}) as never, (async () => {}) as never) };
};

describe("a person's actor", () => {
  it('has its own tools and no other; a thread has none of them', () => {
    expect(rig('actor').tools.map((t) => t.name)).toEqual(['send', 'work_edit', 'list_work', 'read_thread', 'links']);
    expect(rig(null).tools.map((t) => t.name)).not.toContain('work_edit');
  });

  it('does not run on Codex, whose shell cannot be taken away', () => {
    const start = vi.fn();
    expect(() => codexKind({} as never, 'k', start).start({ tools: { hooks: rig('actor').hooks } } as never)).toThrow('does not run on Codex');
    expect(start).not.toHaveBeenCalled();
  });

  it('is no actor before a spare has its session, and never starts as a thread for want of one', () => {
    const session = () => { throw new Error('no session'); };
    expect(actorWork({ work: { session, role: () => undefined } } as never)).toBeUndefined();
    const hooks = { work: { session, role: () => ({ name: 'actor' }) } } as never;
    expect(() => actorWork(hooks)).toThrow('no session');
    expect(() => calvinTools(() => '/w', hooks, (async () => {}) as never, (async () => {}) as never)).toThrow('no session');
  });

  const T = 'cs_0000000000000002';
  const U = 'cs_0000000000000003';
  const run = async (r: ReturnType<typeof rig>, name: string, args: object, id = 'call_1') => {
    const out = await invoke(r.tools.find((t) => t.name === name)!, args as never, { id });
    return (out.content[0] as { text: string }).text;
  };

  it('delivers a message to a fork of the thread it was written in', async () => {
    const r = rig('actor');
    await run(r, 'send', { message: 'op_1', fork: T, why: 'It follows from this' });
    expect(r.calls[0]).toMatchObject({ path: '/work/routes/op_1/answer', body: { fork: T, why: 'It follows from this' } });
  });

  it('delivers a message by its id, once per call, with no words of its own', async () => {
    const r = rig('actor');
    await run(r, 'send', { message: 'op_1', to: T, why: 'The same bug' });
    expect(r.calls).toEqual([{ method: 'POST', path: '/work/routes/op_1/answer', body: { to: T, why: 'The same bug' }, key: 'call_1' }]);
  });

  it('arranges several threads in one call, and reads what came of each', async () => {
    const items = [{ thread: T, change: 'under', result: 'applied' }, { thread: U, change: 'done', result: 'offered' }, { thread: U, change: 'earlier', result: 'refused', reason: 'working' }];
    const r = rig('actor', { 'POST /work/edits': { value: { op: 'op_2', answered: true, items } } });
    const text = await run(r, 'work_edit', { items: [{ thread: T, under: 'top' }, { thread: U, done: true, earlier: true }], why: 'As you asked', message: 'op_1' });
    expect(r.calls).toEqual([{ method: 'POST', path: '/work/edits', body: { items: [{ thread: T, under: null }, { thread: U, done: true, earlier: true }], why: 'As you asked', opId: 'op_1' }, key: 'call_1' }]);
    expect(text).toBe(`${T} under: applied\n${U} done: the person is asked\n${U} earlier: refused (working)\nEnd your turn now, without a word.`);
  });

  it('is told when nothing changed, so that the message still needs an answer', async () => {
    const r = rig('actor', { 'POST /work/edits': { value: { op: null, answered: false, items: [{ thread: T, change: 'under', result: 'refused', reason: 'under_done' }] } } });
    expect(await run(r, 'work_edit', { items: [{ thread: T, under: U }], why: 'x', message: 'op_1' })).toContain('op_1 is not answered yet');
  });

  it('finds open, put away and done threads, by name or not', async () => {
    const row = (id: string, more: object = {}) => ({ kind: 'session', id, title: 'Login', parentSession: null, doneAt: null, earlierAt: null, ...more });
    const r = rig('actor', {
      'GET /work/overview': { threads: [{ id: T, title: 'Login', parent: null, state: 'working' }] },
      'GET /work/search?q=login&things=1': { rows: [row(T), row(U, { doneAt: '2026-12-01' }), { kind: 'result', id: 'res_1' }] },
      'GET /work/threads?earlier=1&done=0&things=1&limit=80': { rows: [row(U, { earlierAt: '2026-12-01' })] },
      'GET /work/threads?done=1&things=1&limit=80': { rows: [row(T, { doneAt: '2026-12-01' })] },
      'GET /work/threads?done=1&earlier=1&things=1&limit=80': { rows: [row(U, { doneAt: '2026-12-01', earlierAt: '2026-12-02' })] },
    });
    expect(await run(r, 'list_work', {})).toBe(`${T}  [working]  "Login"`);
    expect(await run(r, 'list_work', { query: 'login', state: 'done' })).toBe(`${U}  [done]  "Login"`);
    expect(await run(r, 'list_work', { state: 'earlier' })).toBe(`${U}  [earlier]  "Login"`);
    expect((await run(r, 'list_work', { state: 'done' })).split('\n')).toHaveLength(2);
    expect(await run(r, 'list_work', { query: 'nothing' })).toBe('None.');
  });

  it('gets no thread note, no built-in tool and no project settings', () => {
    expect(prefaced(rig('actor').hooks.work, 'hi')).toBe('hi');
    startHarness(new Inbox(), { cwd: '/w', mode: 'default', model: 'claude-opus-5-5', effort: 'low', fast: true, canUseTool: async () => ({ behavior: 'allow' }), calvin: {} as never, only: 'You are hidden' });
    expect(started[0]!.options).toMatchObject({ systemPrompt: 'You are hidden', tools: [], settingSources: [], allowedTools: ['mcp__calvin'] });
  });
});
