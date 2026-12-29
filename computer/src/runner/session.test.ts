// Session against a fake harness and a recording Slack client: when the turn's
// message opens (work 068, "something visible at push") and how its opening
// card flips, and that the end of a turn doesn't hold up the next one.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { WebClient } from '@slack/web-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorsLink, Drift } from './connectors.js';

/** The harness the Session starts: yields what a test feeds it. */
class FakeQuery {
  private buf: SDKMessage[] = [];
  private wake?: () => void;
  private err?: Error;
  feed(...ms: unknown[]) {
    this.buf.push(...(ms as SDKMessage[]));
    this.wake?.();
  }
  /** The harness process dies. */
  fail(e: Error) {
    this.err = e;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.buf.length) yield this.buf.shift()!;
      if (this.err) throw this.err;
      await new Promise<void>((r) => (this.wake = r));
    }
  }
  initializationResult = () => new Promise(() => {});
  interrupt = async () => {};
  relisted: string[] = [];
  reconnectMcpServer = async (name: string) => void this.relisted.push(name);
  close() {}
}
const harness = vi.hoisted(() => ({ q: undefined as unknown as { relisted: string[]; feed(...ms: unknown[]): void; fail(e: Error): void } }));
vi.mock('./harness/claude/process.js', () => ({ startHarness: () => (harness.q = new FakeQuery()) }));
vi.mock('./harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));

const { Session } = await import('./session.js');

type Call = { method: string; args: Record<string, unknown>; ts: string };

/** A Slack client that records every call; `hold` makes a method wait until released. */
function slack() {
  const calls: Call[] = [];
  const held = new Map<string, () => void>();
  const holds = new Set<string>();
  let n = 0;
  const node = (names: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_, k) => (k === 'then' ? undefined : node([...names, String(k)])),
      apply: async (_, __, [args]) => {
        const method = names.join('.');
        const ts = `1.${++n}`;
        calls.push({ method, args, ts });
        if (holds.has(method)) await new Promise<void>((r) => held.set(method, r));
        if (method === 'users.info') return { ok: true, user: { profile: { display_name: 'tester' } } };
        return { ok: true, ts };
      },
    });
  return {
    calls,
    client: node([]) as WebClient,
    hold: (m: string) => holds.add(m),
    release: (m: string) => (holds.delete(m), held.get(m)?.()),
    of: (m: string) => calls.filter((c) => c.method === m),
  };
}

function session(opts: { fresh?: boolean; connectors?: () => ConnectorsLink } = {}) {
  const s = slack();
  const busy: boolean[] = [];
  const cwd = mkdtempSync(path.join(tmpdir(), 'session-test-'));
  const info = { key: 'k', kind: 'thread' as const, channel: 'C1', threadTs: '1.0', userId: 'U1', cwd, title: 't', mode: 'default' as const };
  const sess = new Session(opts.fresh ? info : { ...info, sdkSessionId: 'sdk-1' }, s.client, () => {}, { busy: (b) => void busy.push(b), connectors: opts.connectors });
  return { ...s, sess, busy };
}

afterEach(() => vi.restoreAllMocks());

describe('Session: who prompts wait on (work 112)', () => {
  it('a driver’s message sets `driver`; the owner’s clears it; a participant’s command leaves it', async () => {
    const t = session();
    await t.sess.send('hi', 'U2', [], true, undefined, 'driver');
    expect(t.sess.driver).toBe('U2');
    await t.sess.send('!status', 'U3', [], true, undefined, 'participant');
    expect(t.sess.driver).toBe('U2');
    await t.sess.send('more', 'U1', [], true, undefined, 'owner');
    expect(t.sess.driver).toBeUndefined();
  });
});

describe("Session: the connectors' tools before a turn (design 032, section 4)", () => {
  it.each<[Drift, boolean, string[]]>([['none', false, []], ['added', false, ['connectors']], ['changed', true, []]])('%s: a fresh harness %s, listed again %j', async (drift, fresh, relisted) => {
    let links = 0;
    const t = session({ connectors: () => (links++, { url: 'http://127.0.0.1:1/x', drift: async () => drift, relist: () => {} }) });
    t.sess.prewarm();
    const first = harness.q;
    await t.sess.send('hi', 'U1');
    expect(harness.q !== first).toBe(fresh);
    expect(links).toBe(fresh ? 2 : 1);
    expect(first.relisted).toEqual(relisted);
  });
});
