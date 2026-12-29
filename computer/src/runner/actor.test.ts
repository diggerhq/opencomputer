import { describe, expect, it, vi } from 'vitest';
import type { CloudCall } from './cloud.js';
import type { SessionHooks } from './session.js';

const started: { options: Record<string, unknown> }[] = [];
vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({ ...(await orig<object>()), query: (p: (typeof started)[number]) => (started.push(p), {}) }));

const { actorWork } = await import('./actor.js');
const { calvinTools } = await import('./tools.js');
const { StartBlock } = await import('./start-block.js');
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

  it('gets no thread note, no built-in tool and no project settings', async () => {
    const { hooks, calls } = rig('actor');
    const start = new StartBlock(hooks.work!);
    await start.read(false);
    expect([start.before('hi', false), calls]).toEqual(['hi', []]);
    startHarness(new Inbox(), { cwd: '/w', mode: 'default', model: 'claude-opus-5-5', effort: 'low', fast: true, canUseTool: async () => ({ behavior: 'allow' }), calvin: {} as never, only: 'You are hidden' });
    expect(started[0]!.options).toMatchObject({ systemPrompt: 'You are hidden', tools: [], settingSources: [], allowedTools: ['mcp__calvin'] });
  });
});
