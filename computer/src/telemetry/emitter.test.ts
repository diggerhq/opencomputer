import { describe, expect, it } from 'vitest';
import { type Batch, createTelemetry, type TelemetryOptions } from './emitter.js';

function setup(over: Partial<TelemetryOptions> = {}) {
  const sent: Batch[] = [];
  let mono = 0;
  const t = createTelemetry({
    service: 'host',
    version: 'abc123',
    region: 'westus2',
    send: (b) => void sent.push(b),
    now: () => Date.UTC(2026, 9, 12),
    mono: () => mono,
    ...over,
  });
  return { t, sent, tick: (ms: number) => (mono += ms) };
}

describe('createTelemetry', () => {
  it('never throws when send, now or mono throw', async () => {
    const boom = () => {
      throw new Error('boom');
    };
    const { t } = setup({ send: boom, now: boom, mono: boom });
    expect(() => t.emit('runner.ready')).not.toThrow();
    expect(() => t.start('fork.done').end()).not.toThrow();
    await expect(t.flush()).resolves.toBeUndefined();
    expect(t.dropped.send_failed).toBeGreaterThan(0);
  });
});

describe('telemetry.dropped', () => {
  it('names the refused event and the field that refused it, never the value, and counts one row per kind', async () => {
    const { t, sent } = setup();
    t.emit('runner.launched', { data: { image: 'a/b' } });
    t.emit('runner.launched', { data: { image: 'c/d' } });
    t.emit('runner.ready');
    await t.flush();
    await t.flush();
    const drops = sent.flatMap((b) => b.events).filter((e) => e.event_name === 'telemetry.dropped');
    expect(drops.map((e) => e.data)).toEqual([{ reason: 'invalid', count: 2, event: 'runner.launched', field: 'data.image' }]);
    expect(JSON.stringify(sent)).not.toContain('a/b');
  });
});
