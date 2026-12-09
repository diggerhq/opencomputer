import { describe, expect, it } from 'vitest';
import { type DeviceMeta, deviceTool, HARD_TIMEOUT, INACTIVITY } from './device.js';
import type { Work } from './work.js';

const SID = 'cs_0000000000000001';

function rig(key: string | null = 'lim_key') {
  const puts: Array<{ meta: DeviceMeta } & Record<string, unknown>> = [];
  const lim: Array<{ method: string; url: string; body?: unknown; auth?: string }> = [];
  const w: Work = {
    api: { call: async (_m, _p, o) => (puts.push(o?.body as (typeof puts)[number]), { value: {} }) },
    session: () => ({ id: SID }),
  };
  const fetch = (async (url: string, init: RequestInit) => {
    lim.push({ method: init.method!, url, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: (init.headers as Record<string, string>).authorization });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({
      metadata: { id: 'ios_usea_1' },
      status: { state: 'ready', apiUrl: 'https://a', token: 'control', endpointWebSocketUrl: 'wss://s', streamToken: 'stream' },
    });
  }) as typeof globalThis.fetch;
  const t = deviceTool(w, { key: () => key ?? undefined, fetch, base: 'https://lim' });
  const run = async (args: Parameters<typeof t.handler>[0]) => {
    const r = await t.handler(args, { id: 'call' });
    return { text: r.content[0]!.text, isError: r.isError };
  };
  return { run, puts, lim };
}

describe('device', () => {
  it('starts one device per thread, labelled with it, and publishes only the stream token to the thread', async () => {
    const { run, puts, lim } = rig();
    const r = await run({ action: 'start', app: { name: 'Greeter', bundleId: 'com.x.greeter' } });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.text)).toMatchObject({ id: 'ios_usea_1', drive: 'lim ios <command> --id ios_usea_1' });
    expect(lim[0]).toMatchObject({
      method: 'POST',
      url: 'https://lim/v1/ios_instances?reuseIfExists=true&wait=true',
      auth: 'Bearer lim_key',
      body: { metadata: { labels: { 'opencomputer-session': SID } }, spec: { inactivityTimeout: INACTIVITY, hardTimeout: HARD_TIMEOUT } },
    });
    expect(puts[0]).toMatchObject({
      sid: SID,
      kind: 'device',
      ref: 'ios_usea_1',
      title: 'iPhone · Greeter',
      meta: { provider: 'limrun', platform: 'ios', state: 'ready', app: { name: 'Greeter' }, stream: { url: 'wss://s', token: 'stream' } },
    });
    expect(JSON.stringify(puts)).not.toContain('control');
  });

  it('update merges the app details; stop deletes the device and drops its stream', async () => {
    const { run, puts, lim } = rig();
    await run({ action: 'start', app: { name: 'Greeter' } });
    await run({ action: 'update', app: { commit: 'abc123', buildSeconds: 6 } });
    expect(puts[1].meta.app).toEqual({ name: 'Greeter', commit: 'abc123', buildSeconds: 6 });
    expect((await run({ action: 'stop' })).isError).toBeUndefined();
    expect(lim[1]).toMatchObject({ method: 'DELETE', url: 'https://lim/v1/ios_instances/ios_usea_1' });
    expect(puts[2].meta).toMatchObject({ state: 'ended', app: { commit: 'abc123' } });
    expect(puts[2].meta.stream).toBeUndefined();
    expect(await run({ action: 'stop' })).toMatchObject({ isError: true });
  });

  it('says what is missing without a key, and refuses a device it did not start', async () => {
    expect(await rig(null).run({ action: 'start' })).toMatchObject({ isError: true, text: expect.stringContaining('LIM_API_KEY') });
    expect(await rig().run({ action: 'stop', id: 'ios_other' })).toMatchObject({ isError: true, text: expect.stringContaining('not a device this thread started') });
  });
});
