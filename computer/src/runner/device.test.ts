import { describe, expect, it } from 'vitest';
import { CloudError, type CloudCall } from './cloud.js';
import { type DeviceMeta, deviceTool, endDevices } from './device.js';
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
function rig(start: () => unknown = () => STARTED, pinned = true) {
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
    role: () => null,
  };
  const pins: Array<[string, Record<string, string>]> = [];
  const t = deviceTool(w, pinned ? (layer, vars) => pins.push([layer, vars]) : undefined);
  const run = async (args: Parameters<typeof t.handler>[0]) => {
    const r = await t.handler(args, { id: 'call' });
    return { text: r.content[0]!.text, isError: r.isError };
  };
  return { run, puts, calls, pins, w };
}

describe('device', () => {
  it('starts through the edge, pins the instances in the session environment, and publishes only the stream token to the thread', async () => {
    const { run, puts, calls, pins } = rig();
    const r = await run({ action: 'start', app: { name: 'Greeter', bundleId: 'com.x.greeter' } });
    expect(r.isError).toBeUndefined();
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/work/devices', body: { platform: 'ios' } });
    expect(calls[0]!.timeout).toBeGreaterThan(30_000);
    const out = JSON.parse(r.text);
    expect(out).toMatchObject({ id: 'ios_usea_1', build: { kind: 'xcode', attached: true, how: expect.stringContaining('lim xcode build . --sdk iphonesimulator --no-create') } });
    // Pinned by environment, not per directory: a build anywhere targets the attached sandbox.
    expect(pins).toEqual([['device-ios', {
      LIM_IOS_INSTANCE_URL: 'https://a',
      LIM_IOS_INSTANCE_TOKEN: 'control',
      LIM_XCODE_INSTANCE_URL: 'https://x',
      LIM_XCODE_INSTANCE_TOKEN: 'buildtok',
    }]]);
    expect(out.pinned).toContain('LIM_XCODE_INSTANCE_TOKEN');
    expect(r.text).not.toContain('set-instance --api-url');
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
    const { run, pins } = rig(() => ({ ...STARTED, id: 'android_1', platform: 'android', adbUrl: 'wss://adb', build: null, buildError: 'Limrun answered 503' }));
    const out = JSON.parse((await run({ action: 'start', platform: 'android' })).text);
    expect(pins).toEqual([['device-android', { LIM_ANDROID_INSTANCE_URL: 'https://a', LIM_ANDROID_INSTANCE_TOKEN: 'control', LIM_ANDROID_INSTANCE_ADB_URL: 'wss://adb' }]]);
    expect(out.build.error).toContain('Limrun answered 503');
    expect(out.build.error).toContain('--no-create');
  });

  it('starts a Mac: pins the macOS instance and its Xcode sandbox, builds with --sdk macosx, and drives it with lim macos', async () => {
    const MAC = { ...STARTED, id: 'macos_usea_1', platform: 'macos', apiUrl: 'https://m', token: 'mactok' };
    let next: unknown = STARTED;
    const { run, pins, puts } = rig(() => next);
    await run({ action: 'start' });
    next = MAC;
    const out = JSON.parse((await run({ action: 'start', platform: 'macos', app: { name: 'Notes' } })).text);
    expect(pins.at(-1)).toEqual(['device-macos', {
      LIM_MACOS_INSTANCE_URL: 'https://m',
      LIM_MACOS_INSTANCE_TOKEN: 'mactok',
      LIM_XCODE_INSTANCE_URL: 'https://x',
      LIM_XCODE_INSTANCE_TOKEN: 'buildtok',
    }]);
    expect(out.build.how).toContain('lim xcode build --sdk macosx --no-create');
    expect(out.drive).toContain('lim macos screenshot');
    expect(out.drive).toContain('app-log');
    // The thread's iPhone is on the same sandbox: each build names its SDK.
    expect(out.build.shared).toContain('--sdk macosx');
    expect(out.build.shared).toContain('--sdk iphonesimulator');
    expect(puts.at(-1)).toMatchObject({ ref: 'macos_usea_1', title: 'Mac · Notes', meta: { platform: 'macos', state: 'ready' } });
    // A Mac alone says nothing of a shared sandbox.
    const alone = JSON.parse((await rig(() => MAC).run({ action: 'start', platform: 'macos' })).text);
    expect(alone.build.shared).toBeUndefined();
  });

  it('without a session environment, answers the exports to prefix commands with', async () => {
    const out = JSON.parse((await rig(undefined, false).run({ action: 'start' })).text);
    expect(out.select).toBe(
      "prefix lim commands with: export LIM_IOS_INSTANCE_URL='https://a' LIM_IOS_INSTANCE_TOKEN='control' LIM_XCODE_INSTANCE_URL='https://x' LIM_XCODE_INSTANCE_TOKEN='buildtok';",
    );
  });

  it('update merges the app details; stop deletes the device through the edge and drops its stream', async () => {
    const { run, puts, calls, pins } = rig();
    await run({ action: 'start', app: { name: 'Greeter' } });
    await run({ action: 'update', app: { commit: 'abc123', buildSeconds: 6 } });
    expect(puts[1]!.meta.app).toEqual({ name: 'Greeter', commit: 'abc123', buildSeconds: 6 });
    expect((await run({ action: 'stop' })).isError).toBeUndefined();
    expect(calls[1]).toMatchObject({ method: 'DELETE', path: '/work/devices/ios_usea_1', query: { platform: 'ios' } });
    expect(puts[2]!.meta).toMatchObject({ state: 'ended', app: { commit: 'abc123' } });
    expect(puts[2]!.meta.stream).toBeUndefined();
    expect(pins.at(-1)).toEqual(['device-ios', {}]);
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

  it('as the session ends, stops every device of the session through the edge once one was started; a failure is only logged', async () => {
    const { run, calls, w } = rig();
    await run({ action: 'start' });
    await endDevices(w);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/work/devices' });
    const n = calls.length;
    await endDevices(w); // nothing started since
    expect(calls.length).toBe(n);
    const failing = rig();
    await failing.run({ action: 'start' });
    failing.w.api.call = async () => {
      throw new CloudError(502, 'device_failed', 'Limrun answered 500');
    };
    await expect(endDevices(failing.w)).resolves.toBeUndefined();
  });
});
