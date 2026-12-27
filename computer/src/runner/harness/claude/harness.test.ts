// A bot's renewal as Claude Code is started for it (design 028 5.2). The hook is the only thing that keeps the Doc turn
// from running Bash: a wiring that lost it, or a new conversation that resumed the old one, would show nowhere else.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { Effect, Stream } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DocTurn } from '../../doc-turn.js';
import type { Work } from '../../work.js';
import type { CompactorHost, Running } from '../types.js';

type Fake = { options: Options; end(m: object): void };
const started: Fake[] = [];
vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({
  ...(await orig<object>()),
  deleteSession: async () => {},
  query: ({ options }: { options: Options }) => {
    let end!: (m: object) => void;
    const first = new Promise<object>((r) => (end = r));
    started.push({ options, end });
    return { next: async () => ({ done: false, value: await first }), interrupt: async () => {}, close() {}, initializationResult: async () => ({}), [Symbol.asyncIterator]() { return this; } };
  },
}));
vi.mock('../../skills.js', () => ({ ensureSkills: () => [] }));

const { claude } = await import('./harness.js');
const { DEFAULT_SHADOW } = await import('./shadow.js');

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it('forks into a turn that may write the Doc and nothing else, then starts a conversation of its own', async () => {
  const work = { api: { call: async () => ({ doc: { rev: 1, text: '', spans: [] } }) }, session: () => ({ id: 'cs_0000000000000001' }) } as unknown as Work;
  const turn = new DocTurn(work);
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'calvin-renewal-'));
  const adopted: unknown[] = [];
  const hooks = { start: { is: 'self', docTurn: () => turn, mayStartAnew: async () => 'yes' } };
  const host = {
    info: { cwd, sdkSessionId: 'live-1' },
    isBusy: false,
    hooks,
    spec: () => ({ cwd, resume: 'live-1', mode: 'bypassPermissions', model: 'm', effort: 'high', speed: 'fast', gate: async () => ({}), tools: { cwd: () => cwd, hooks, remind: async () => undefined } }),
    adopt: (run: Running, ...a: unknown[]) => void ((host as { run?: Running }).run = run, adopted.push(a)),
    setStatus() {},
  } as unknown as CompactorHost;
  const compactor = claude.compactor!(host);
  compactor.turnEnded(130_000, true);
  await vi.advanceTimersByTimeAsync(DEFAULT_SHADOW.settleMs + 10);

  const fork = started[0]!;
  expect(fork.options).toMatchObject({ resume: 'live-1', forkSession: true, sessionId: expect.any(String) });
  const asked = async (tool_name: string) => {
    const out = await fork.options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name } as never, undefined, { signal: new AbortController().signal });
    return (out as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision;
  };
  for (const tool of ['Bash', 'Write', 'Agent', 'WebFetch', 'mcp__calvin__start_thread']) expect(await asked(tool)).toBe('deny');
  for (const tool of ['mcp__calvin__doc_edit', 'mcp__calvin__doc_read']) expect(await asked(tool)).toBe('allow');

  turn.saved = true;
  fork.end({ type: 'user' });
  await vi.advanceTimersByTimeAsync(0);
  const next = started[1]!.options;
  expect([next.resume, next.forkSession, next.hooks!.PreToolUse]).toEqual([undefined, undefined, undefined]);
  expect(adopted).toEqual([[next.sessionId, 0, true]]);
  expect(next.sessionId).not.toBe(fork.options.sessionId);

  // What the new conversation began with, as Claude Code counts it, is what it is next renewed against when idle.
  started[1]!.end({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 1_000, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 4_000 } } } });
  await Effect.runPromise(host.run!.harness.events.pipe(Stream.take(1), Stream.runDrain));
  const idle = async (ctx: number) => (compactor.turnEnded(ctx, false), await vi.advanceTimersByTimeAsync(DEFAULT_SHADOW.idleMs + 10), started.length);
  expect(await idle(74_000)).toBe(2);
  expect(await idle(76_000)).toBe(3);
});
