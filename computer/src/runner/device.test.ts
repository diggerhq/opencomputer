import { describe, expect, it } from 'vitest';
import { type CloudCall } from './cloud.js';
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
});
