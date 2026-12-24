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

const rig = (role: 'actor' | null) => {
  const calls: Array<{ method: string; path: string; body: unknown; key?: string }> = [];
  const hooks = {
    work: {
      api: { call: async (method: string, path: string, o?: CloudCall) => (calls.push({ method, path, body: o?.body, key: o?.key }), {}) },
      session: () => ({ id: 'cs_0000000000000001', role: role && { name: role } }),
    },
  } as unknown as SessionHooks;
  return { calls, hooks, tools: calvinTools(() => '/w', hooks, (async () => {}) as never, (async () => {}) as never) };
};

describe("a person's actor", () => {
  it('has its own tools and no other; a thread has none of them', () => {
    expect(rig('actor').tools.map((t) => t.name)).toEqual(['route', 'place', 'link', 'would_tell']);
    expect(rig(null).tools.map((t) => t.name)).not.toContain('route');
  });

  it('does not run on Codex, whose shell cannot be taken away', () => {
    const start = vi.fn();
    expect(() => codexKind({} as never, 'k', start).start({ tools: { hooks: rig('actor').hooks } } as never)).toThrow('does not run on Codex');
    expect(start).not.toHaveBeenCalled();
  });

  it('is no actor before a spare has its session', () => {
    expect(actorWork({ work: { session: () => { throw new Error('no session'); } } } as never)).toBeUndefined();
  });

  it('answers a route once per call, and delivers nothing it would tell', async () => {
    const { calls, tools } = rig('actor');
    const by = (n: string) => tools.find((t) => t.name === n)!;
    await invoke(by('route'), { routeId: 'op_1', to: 'cs_0000000000000002', why: 'The same bug' }, { id: 'call_1' });
    expect(calls).toEqual([{ method: 'POST', path: '/work/routes/op_1/answer', body: { to: 'cs_0000000000000002', why: 'The same bug' }, key: 'call_1' }]);
    await invoke(by('would_tell'), { thread: 'cs_0000000000000002', what: 'x' }, { id: 'call_2' });
    expect(calls).toHaveLength(1);
  });

  it('gets no thread note, no built-in tool and no project settings', () => {
    expect(prefaced(rig('actor').hooks.work, 'hi')).toBe('hi');
    startHarness(new Inbox(), { cwd: '/w', mode: 'default', model: 'claude-opus-5-5', effort: 'low', fast: true, canUseTool: async () => ({ behavior: 'allow' }), calvin: {} as never, only: 'You are hidden' });
    expect(started[0]!.options).toMatchObject({ systemPrompt: 'You are hidden', tools: [], settingSources: [], allowedTools: ['mcp__calvin'] });
  });
});
