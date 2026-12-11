import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { checkEvent } from '../telemetry/validate.js';
import { createTelemetry, type Batch } from '../telemetry/emitter.js';
import { cpuPct, diskReport, hostSampler, pressure } from './sample.js';

describe('host.sample', () => {
  it('reads pressure stall information, skipping what the kernel lacks', () => {
    const files: Record<string, string> = {
      io: 'some avg10=12.50 avg60=3.00 avg300=1.00 total=1\nfull avg10=4.25 avg60=1.00 avg300=0.50 total=1\n',
      cpu: 'some avg10=0.10 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    };
    const read = (f: string) => {
      if (!(f in files)) throw new Error('ENOENT');
      return files[f];
    };
    expect(pressure(read)).toEqual({ io_some_avg10: 12.5, io_full_avg10: 4.25, cpu_some_avg10: 0.1 });
  });

  it('measures CPU busy share between readings', () => {
    expect(cpuPct({ idle: 100, total: 200 }, { idle: 175, total: 300 })).toBe(25);
    expect(cpuPct({ idle: 100, total: 200 }, { idle: 100, total: 200 })).toBeUndefined();
  });

  it('samples the machine and passes the boundary', async () => {
    const sample = hostSampler(tmpdir());
    const data = sample({ runners: 2, busy_runners: 1, gateway_connected: false, telemetry_spooled_bytes: 10, telemetry_dropped: 0 });
    expect(data).toMatchObject({ runners: 2, busy_runners: 1, gateway_connected: false });
    expect(typeof data.load1).toBe('number');
    expect(typeof data.mem_used_mb).toBe('number');
    expect(typeof data.disk_free_mb).toBe('number');
    expect('oldest_fetch_age_s' in data).toBe(false);
    const sent: Batch[] = [];
    const t = createTelemetry({ service: 'host', version: 'v', region: 'r', send: (b) => void sent.push(b) });
    t.emit('host.sample', { data });
    await t.flush();
    expect(t.dropped).toEqual({});
    expect(checkEvent(sent[0].events[0]).ok).toBe(true);
  });
});

describe('diskReport', () => {
  it('reports the data volume for the gateway (work 071)', () => {
    const r = diskReport(tmpdir());
    expect(r?.t).toBe('disk');
    expect(r!.totalBytes).toBeGreaterThan(0);
    expect(r!.freeBytes).toBeGreaterThanOrEqual(0);
    expect(r!.freeBytes).toBeLessThanOrEqual(r!.totalBytes);
  });

  it('is undefined for a path it cannot read', () => {
    expect(diskReport('/nonexistent/sp-data')).toBeUndefined();
  });
});
