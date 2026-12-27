import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startHostTelemetry } from './telemetry.js';

let dataDir: string;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 }))); // nothing leaves: the spool shows what would
  dataDir = mkdtempSync(path.join(tmpdir(), 'host-telemetry-'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

const start = (url?: string) => startHostTelemetry({ dataDir, url, version: 'abc123', region: 'local', base: {} });
const spool = () => path.join(dataDir, 'state', 'telemetry', 'spool');
const spooled = () => readdirSync(spool()).map((f) => readFileSync(path.join(spool(), f), 'utf8')).join('');

describe('startHostTelemetry', () => {
  it('keeps what a start emits before its `welcome`, once a `welcome` has brought the URL', async () => {
    const first = start();
    first.renew('credential', 'https://collector.test');
    await first.close(0);

    const second = start(); // no `welcome` yet
    second.t.emit('host.release_runners', { data: { kept: 35, stopped: 0, wire: 'w' } });
    await vi.advanceTimersByTimeAsync(2000); // the flush that used to discard it
    expect(spooled()).toContain('host.release_runners');
    await second.close(0);
  });

  it('spools nothing on a host that was never given a URL', async () => {
    const t = start();
    t.t.emit('host.release_runners', { data: { kept: 0, stopped: 0, wire: 'w' } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(() => readdirSync(spool())).toThrow();
    await t.close(0);
  });

  it("host.env's URL wins over a saved one", async () => {
    const first = start();
    first.renew('credential', 'https://saved.test');
    await first.close(0);
    const second = start('https://env.test');
    second.t.emit('host.release_runners', { data: { kept: 0, stopped: 0, wire: 'w' } });
    await vi.advanceTimersByTimeAsync(4000);
    expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).toContain('https://env.test/v1/events');
    expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).not.toContain('https://saved.test/v1/events');
    await second.close(0);
  });

  it("follows a `welcome`'s URL when the saved one is another (the collector moved)", async () => {
    const first = start();
    first.renew('credential', 'https://old.test');
    await first.close(0);
    const second = start();
    second.renew('credential', 'https://new.test');
    second.t.emit('host.release_runners', { data: { kept: 0, stopped: 0, wire: 'w' } });
    await vi.advanceTimersByTimeAsync(4000);
    expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).toContain('https://new.test/v1/events');
    expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).not.toContain('https://old.test/v1/events');
    await second.close(0);
    expect(readFileSync(path.join(dataDir, 'state', 'telemetry', 'url'), 'utf8').trim()).toBe('https://new.test');
  });

  it('does not send to a saved value that is not a URL', async () => {
    mkdirSync(path.join(dataDir, 'state', 'telemetry'), { recursive: true });
    writeFileSync(path.join(dataDir, 'state', 'telemetry', 'url'), 'not a url\n');
    const t = start();
    t.t.emit('host.release_runners', { data: { kept: 0, stopped: 0, wire: 'w' } });
    await vi.advanceTimersByTimeAsync(4000);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(() => readdirSync(spool())).toThrow();
    await t.close(0);
  });
});
