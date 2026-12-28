// A turn the model provider refused for credits (work 216): in telemetry it is
// a failed turn with `error_code` credits, also when Slack shows nothing of it
// (silence.ts: the gateway's paywall stands in), so an alert can tell it from
// a refused key (`authentication_failed`).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Batch } from '../telemetry/emitter.js';
import type { HarnessEvent } from './harness/types.js';

vi.mock('./harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const T0 = Date.parse('2026-10-26T00:00:00Z');
const REFUSED: HarnessEvent[] = [{ t: 'limit', kind: 'credits' }, { t: 'turn_ended', reason: 'error', detail: 'credits' }];

describe('a turn refused for credits, in telemetry', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: T0 });
  });
  afterEach(() => void vi.useRealTimers());

  async function run(...events: HarnessEvent[]) {
    const T = await import('./api/testing.js');
    const { createTelemetry } = await import('../telemetry/emitter.js');
    const { TurnEvents } = await import('./turn-events.js');
    const t = T.fakeSession([]);
    const batches: Batch[] = [];
    const telemetry = createTelemetry({ service: 'runner', version: 'test', region: 'local', send: (b) => void batches.push(b) });
    t.sess.hooks.turns = new TurnEvents(telemetry, { model: () => undefined, tierOf: () => undefined, provider: () => undefined });
    t.sess.hooks.turns.delivered(undefined, 'tn_1');
    const p = t.sess.send('do the thing', 'U1', [], true, { turnId: 'tn_1' } as never);
    await t.settle();
    await p;
    await t.feed({ t: 'request', phase: 'start' }, ...events);
    await t.settle(3000);
    await telemetry.flush();
    return batches.flatMap((b) => b.events ?? []).filter((e) => e.event_name === 'turn.ended');
  }

  it('fails as credits when it did nothing, though Slack shows nothing of it', async () => {
    const T = await import('./api/testing.js');
    expect(await run(T.first(), ...REFUSED)).toEqual([expect.objectContaining({ outcome: 'failed', error_type: 'harness_error', error_code: 'credits' })]);
  });

  it('fails as credits after it said something', async () => {
    const T = await import('./api/testing.js');
    expect(await run(T.first(), ...T.text('0', 'Looking.'), ...REFUSED)).toEqual([expect.objectContaining({ outcome: 'failed', error_code: 'credits' })]);
  });

  it('a refused key is not credits', async () => {
    const T = await import('./api/testing.js');
    expect(await run(T.first(), { t: 'turn_ended', reason: 'error', detail: 'authentication_failed' })).toEqual([
      expect.objectContaining({ outcome: 'failed', error_code: 'authentication_failed' }),
    ]);
  });
});
