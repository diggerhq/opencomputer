import { describe, expect, it } from 'vitest';
import { CloudError, type CloudCall } from './cloud.js';
import { type DeviceMeta, deviceTool } from './device.js';
import type { Work } from './work.js';

const SID = 'cs_0000000000000001';

const STARTED = {
  id: 'ios_usea_1',
  platform: 'ios',
  apiUrl: 'https://a',
  token: 'control',
  stream: { url: 'wss://s', token: 'stream' },
  build: { kind: 'xcode', id: 'xcode_1', apiUrl: 'https://x', token: 'buildtok', attached: true },
};

/** The edge: `/work/devices` answers `start`; result PUTs are recorded. */
function rig(start: () => unknown = () => STARTED) {
  const puts: Array<{ meta: DeviceMeta } & Record<string, unknown>> = [];
  const calls: Array<{ method: string; path: string } & CloudCall> = [];
  const w: Work = {
    api: {
      call: async (method, path, o = {}) => {
        if (path.startsWith('/work/results/')) return puts.push(o.body as (typeof puts)[number]), { value: {} };
        calls.push({ method, path, ...o });
        return method === 'POST' ? start() : { id: 'ios_usea_1', stopped: true };
      },
    },
    session: () => ({ id: SID }),
  };
  const t = deviceTool(w);
  const run = async (args: Parameters<typeof t.handler>[0]) => {
    const r = await t.handler(args, { id: 'call' });
    return { text: r.content[0]!.text, isError: r.isError };
  };
  return { run, puts, calls };
}

describe('device', () => {
  it('starts through the edge, answers the keyless lim commands, and publishes only the stream token to the thread', async () => {
    const { run, puts, calls } = rig();
    const r = await run({ action: 'start', app: { name: 'Greeter', bundleId: 'com.x.greeter' } });
    expect(r.isError).toBeUndefined();
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/work/devices', body: { platform: 'ios' } });
    expect(calls[0]!.timeout).toBeGreaterThan(30_000);
    const out = JSON.parse(r.text);
    expect(out).toMatchObject({ id: 'ios_usea_1', build: { kind: 'xcode', attached: true, how: expect.stringContaining('lim xcode build') } });
    expect(out.select).toEqual([
      "lim ios set-instance --api-url 'https://a' --token 'control'",
      "lim xcode set-instance --api-url 'https://x' --token 'buildtok'",
    ]);
    expect(r.text).not.toContain('LIM_API_KEY');
    expect(puts[0]).toMatchObject({
      sid: SID,
      kind: 'device',
      ref: 'ios_usea_1',
      title: 'iPhone · Greeter',
      meta: { provider: 'limrun', platform: 'ios', state: 'ready', app: { name: 'Greeter' }, stream: { url: 'wss://s', token: 'stream' } },
    });
    expect(JSON.stringify(puts)).not.toContain('control');
    expect(JSON.stringify(puts)).not.toContain('buildtok');
  });

  it('gives Android its adb URL, and says how to go on without an attached build sandbox', async () => {
    const { run } = rig(() => ({ ...STARTED, id: 'android_1', platform: 'android', adbUrl: 'wss://adb', build: null, buildError: 'Limrun answered 503' }));
    const out = JSON.parse((await run({ action: 'start', platform: 'android' })).text);
    expect(out.select).toEqual(["lim android set-instance --api-url 'https://a' --token 'control' --adb-websocket-url 'wss://adb'"]);
    expect(out.build.error).toContain('Limrun answered 503');
  });

  it('update merges the app details; stop deletes the device through the edge and drops its stream', async () => {
    const { run, puts, calls } = rig();
    await run({ action: 'start', app: { name: 'Greeter' } });
    await run({ action: 'update', app: { commit: 'abc123', buildSeconds: 6 } });
    expect(puts[1]!.meta.app).toEqual({ name: 'Greeter', commit: 'abc123', buildSeconds: 6 });
    expect((await run({ action: 'stop' })).isError).toBeUndefined();
    expect(calls[1]).toMatchObject({ method: 'DELETE', path: '/work/devices/ios_usea_1', query: { platform: 'ios' } });
    expect(puts[2]!.meta).toMatchObject({ state: 'ended', app: { commit: 'abc123' } });
    expect(puts[2]!.meta.stream).toBeUndefined();
    expect(await run({ action: 'stop' })).toMatchObject({ isError: true });
  });

  it("relays the edge's refusal (the organization's limit, devices off), and refuses a device it did not start", async () => {
    const limit = 'Your organization already runs 2 devices, the most it may run at once (2); stop one before starting another.';
    const r = await rig(() => {
      throw new CloudError(429, 'device_limit', limit, 'device_limit');
    }).run({ action: 'start' });
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining('stop one before starting another') });
    expect(await rig().run({ action: 'stop', id: 'ios_other' })).toMatchObject({ isError: true, text: expect.stringContaining('not a device this thread started') });
  });
});
