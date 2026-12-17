import type { SpareProcess } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';

const started: { options: { settings: Record<string, unknown> } }[] = [];
vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({
  ...(await orig<object>()),
  query: (p: (typeof started)[number]) => (started.push(p), {}),
}));

const { claimHarness, startHarness } = await import('./process.js');
const { Inbox } = await import('./inbox.js');
const { SYSTEM_APPEND } = await import('../../system-prompt.js');

const base = { cwd: '/w', mode: 'default', model: 'claude-opus-5-5', effort: 'medium' } as const;

describe('fast mode follows the session speed', () => {
  it.each([
    [true, true],
    [false, false],
  ])('a claim with fast=%s overlays fastMode %s next to the effort', (fast, fastMode) => {
    const claims: unknown[] = [];
    const spare = { claim: (p: unknown) => (claims.push(p), {}) } as unknown as SpareProcess;
    claimHarness(spare, new Inbox(), { ...base, fast });
    expect(claims[0]).toMatchObject({ options: { settings: { effortLevel: 'medium', fastMode } } });
  });

  it('a cold start sets fastMode from the spec, keeping the shared settings', () => {
    const calvin = {} as never;
    startHarness(new Inbox(), { ...base, fast: false, canUseTool: async () => ({ behavior: 'allow' }), calvin });
    startHarness(new Inbox(), { ...base, fast: true, canUseTool: async () => ({ behavior: 'allow' }), calvin });
    expect(started.map((p) => p.options.settings.fastMode)).toEqual([false, true]);
    expect(started[0].options.settings).toMatchObject({ precomputeCompactionEnabled: true });
  });
});

describe("a session's part reaches Claude Code where it starts (design 025 sections 8.9 and 8.10)", () => {
  const calvin = {} as never;
  const canUseTool = async () => ({ behavior: 'allow' }) as never;
  const claimed = (of?: { part: 'area' | 'work' | 'helper' | null; slack: boolean }) => {
    const claims: { options: Record<string, any> }[] = [];
    const spare = { claim: (p: (typeof claims)[number]) => (claims.push(p), {}) } as unknown as SpareProcess;
    claimHarness(spare, new Inbox(), { ...base, fast: true, ...(of ? { of } : {}) });
    return claims[0].options;
  };
  const cold = (of?: { part: 'area' | 'work' | 'helper' | null; slack: boolean }) => {
    startHarness(new Inbox(), { ...base, fast: true, canUseTool, calvin, ...(of ? { of } : {}) });
    return started.at(-1)!.options as Record<string, any>;
  };

  it('with no part a claim and a cold start are as they were', () => {
    for (const of of [undefined, { part: null, slack: true }]) {
      const c = claimed(of);
      expect(c.settings).toEqual({ effortLevel: 'medium', fastMode: true });
      expect(c).not.toHaveProperty('appendSystemPrompt');
      const s = cold(of);
      expect(s).not.toHaveProperty('disallowedTools');
      expect(s.systemPrompt.append).toBe(SYSTEM_APPEND);
      expect(s.settings).not.toHaveProperty('permissions');
    }
  });

  it("a claim denies the part's blocked tools in its settings overlay, a cold start in disallowedTools", () => {
    expect(claimed({ part: 'work', slack: true }).settings.permissions).toEqual({ deny: ['AskUserQuestion'] });
    expect(claimed({ part: 'area', slack: true }).settings.permissions.deny).toEqual(expect.arrayContaining(['AskUserQuestion', 'Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Agent']));
    expect(cold({ part: 'helper', slack: false }).disallowedTools).toEqual(['AskUserQuestion']);
    expect(cold({ part: 'area', slack: false }).disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Agent']));
  });

  it('the part rule is chosen at the claim and at a cold start, after the surface text', () => {
    const c = claimed({ part: 'area', slack: true }).appendSystemPrompt as string;
    expect(c.startsWith(SYSTEM_APPEND)).toBe(true);
    expect(c.slice(SYSTEM_APPEND.length)).toContain('You are the session of an area');
    const s = cold({ part: 'work', slack: false }).systemPrompt;
    expect(s).toMatchObject({ type: 'preset', preset: 'claude_code', snapshot: true });
    expect(s.append).toContain('You are being driven from an app');
    expect(s.append).toContain('You are the session of one piece of work');
    expect(s.append).not.toContain('You are being driven from Slack');
  });
});
