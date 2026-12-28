import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Drops } from '../telemetry/emitter.js';
import { startHostTelemetry } from './telemetry.js';

const spooled = (dataDir: string) => {
  const dir = path.join(dataDir, 'state', 'telemetry', 'spool');
  return readdirSync(dir).flatMap((f) => readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
};

describe('relayed runner telemetry that is refused', () => {
  it('is named only by names we define, in a bounded number of rows, with exact counts', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'host-telemetry-'));
    const h = startHostTelemetry({ dataDir, url: 'http://127.0.0.1:1', version: 'v', region: 'r', base: {}, intervalMs: 60_000 });
    const made = Array.from({ length: 100 }, (_, i) => ({ event_name: `secret.word${i}`, service_name: 'runner' }));
    h.relay({ events: [...made, { event_name: 'runner.ready', service_name: 'runner', data: { leaked_text: 1 } }], turns: [] });
    await h.close(10);
    const drops = spooled(dataDir).map((l) => l.e).filter((e) => e?.event_name === 'telemetry.dropped').map((e) => e.data);
    expect(drops.length).toBeLessThanOrEqual(Drops.KINDS + 1);
    expect(drops.reduce((n, d) => n + d.count, 0)).toBe(101);
    expect(drops.every((d) => d.event === undefined || d.event === 'unknown' || d.event === 'runner.ready')).toBe(true);
    expect(JSON.stringify(drops)).not.toMatch(/secret|leaked/);
  });
});
