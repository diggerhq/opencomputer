// The stamps of a Slack message's chain (design 029, 0c). Tinybird's
// `slack_chain` reads these names, and a renamed or dropped one reads there as
// a message that got lost, so they are a contract: this holds the runner's
// half of it, from a delivery to what Slack confirmed, and that measuring
// changes nothing Slack is sent, nor when.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Batch } from '../telemetry/emitter.js';

vi.mock('./harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const T0 = Date.parse('2026-10-26T00:00:00Z');
const REPLY = ['The build ', 'broke in the wire Worker.', ' It is fixed.'];

describe('the stamps of a Slack message’s chain', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: T0 });
  });
  afterEach(() => void vi.useRealTimers());

  /** One message answered and another steered into it, by a session that is measured or not. */
  async function run(measured: boolean) {
    const T = await import('./api/testing.js');
    const { createTelemetry } = await import('../telemetry/emitter.js');
    const { TurnEvents } = await import('./turn-events.js');
    const { meteredClient } = await import('./surface-meter.js');
    const rec: unknown[] = [];
    const t = T.fakeSession(rec);
    const batches: Batch[] = [];
    const telemetry = createTelemetry({ service: 'runner', version: 'test', region: 'local', send: (b) => void batches.push(b) });
    const turns = new TurnEvents(telemetry, { model: () => undefined, tierOf: () => undefined, provider: () => undefined });
    const thread = t.sess.thread as unknown as { client: object };
    const calls: { method: string; args: unknown; at: number }[] = [];
    const push = rec.push.bind(rec);
    rec.push = (...rs: unknown[]) => {
      for (const r of rs as { slack?: string; args?: unknown }[]) if (r.slack) calls.push({ method: r.slack, args: structuredClone(r.args), at: Date.now() });
      return push(...rs);
    };
    if (measured) {
      t.sess.hooks.turns = turns;
      thread.client = meteredClient(thread.client, (c) => turns.surfaceCall(c));
    }
    const say = async (text: string, turnId: string) => {
      turns.delivered(undefined, turnId);
      const p = t.sess.send(text, 'U1', [], true, { turnId } as never);
      await t.settle();
      await p;
    };
    await say('why is it red?', 'tn_first');
    await t.feed({ t: 'request', phase: 'start' }, T.first(), ...T.text('0', ...REPLY), ...T.tool('t1', 'Bash', { command: 'ls' }));
    await say('and the tests?', 'tn_steer');
    await t.feed(T.result('t1', 'ok'), { t: 'request', phase: 'start' }, T.first(), ...T.text('0', 'They pass.'), T.done());
    await t.settle(3000);
    await telemetry.flush();
    const events = batches.flatMap((b) => b.events ?? []);
    return { calls, events, all: (name: string) => events.filter((e) => e.event_name === name) };
  }

  it('names the message at every hop, a steer’s too', async () => {
    const { all } = await run(true);
    const ids = (name: string) => all(name).map((e) => e.data?.public_turn_id);
    expect(ids('delivery.received')).toEqual(['tn_first', 'tn_steer']);
    expect(ids('prompt.pushed')).toEqual(['tn_first', 'tn_steer']);
    expect(ids('turn.started')).toEqual(['tn_first']);
    expect(ids('input.delivered')).toEqual(['tn_first', 'tn_steer']);
    const turn = all('turn.started')[0].turn_id;
    expect(all('input.delivered').map((e) => e.turn_id)).toEqual([turn, turn]);
  });

  it('a write says which stretch of the text it carries, and when each hop had it', async () => {
    const { all } = await run(true);
    const writes = all('surface.call').filter((e) => e.data?.first_text_at !== undefined);
    const d = writes.map((e) => e.data as Record<string, number>);
    expect(d.length).toBeGreaterThan(1);
    for (const w of d) {
      expect(w.first_text_at).toBeGreaterThanOrEqual(T0);
      expect(w.last_text_at).toBeGreaterThanOrEqual(w.first_text_at);
      expect(w.released_at).toBeGreaterThanOrEqual(w.first_text_at);
      expect(w.requested_at).toBeGreaterThanOrEqual(w.released_at);
    }
    expect(d[0].first_offset).toBe(0);
    // The first block ends where its text does; the harness reuses its id, and the next starts over.
    expect(d.some((w) => w.last_offset === REPLY.join('').length)).toBe(true);
    expect(d.at(-1)).toMatchObject({ first_offset: 0, last_offset: 'They pass.'.length });
    expect(all('surface.call').every((e) => typeof e.data?.requested_at === 'number')).toBe(true);
  });

  it('no words leave with them', async () => {
    const { events } = await run(true);
    expect(events.length).toBeGreaterThan(10);
    const sent = JSON.stringify(events);
    for (const words of [...REPLY, 'They pass.', 'why is it red?', 'and the tests?']) expect(sent).not.toContain(words.trim());
  });

  it('Slack is sent the same calls at the same times as unmeasured', async () => {
    const bare = await run(false);
    vi.resetModules();
    vi.setSystemTime(T0);
    const measured = await run(true);
    expect(bare.calls.length).toBeGreaterThan(3);
    // A step's id is random; which one it is, in the order they come, is not.
    const named = (calls: unknown[]) => {
      const seen: string[] = [];
      return JSON.parse(JSON.stringify(calls).replace(/run-[0-9a-f]{8}/g, (id) => `run-${seen.includes(id) ? seen.indexOf(id) : seen.push(id) - 1}`));
    };
    expect(named(measured.calls)).toEqual(named(bare.calls));
  });

  it('claims no time it does not know: a steer Codex took, a message the harness died holding', async () => {
    const { createTelemetry } = await import('../telemetry/emitter.js');
    const { TurnEvents } = await import('./turn-events.js');
    const batches: Batch[] = [];
    const telemetry = createTelemetry({ service: 'runner', version: 'test', region: 'local', send: (b) => void batches.push(b) });
    const turns = new TurnEvents(telemetry, { model: () => undefined, tierOf: () => undefined, provider: () => undefined, steersUnreported: () => true });
    const push = (id: string, steer: boolean) => (turns.delivered(undefined, id), turns.pushed(steer, 'person', id));
    push('tn_first', false);
    turns.event({ t: 'request', phase: 'start' }); // Codex's `turn/started`, its only one
    push('tn_steer', true); // into that turn: no request says when
    turns.ended(false);
    push('tn_lost', false);
    turns.harnessEnded();
    push('tn_next', false);
    turns.event({ t: 'request', phase: 'start' });
    await telemetry.flush();
    const delivered = batches.flatMap((b) => b.events ?? []).filter((e) => e.event_name === 'input.delivered');
    expect(delivered.map((e) => e.data?.public_turn_id)).toEqual(['tn_first', 'tn_next']);
  });
});
