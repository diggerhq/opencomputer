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
