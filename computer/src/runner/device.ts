// `device` (work 002 in native-apps-ws): a thread's agent starts a simulator
// or emulator on Limrun to build, test and record the app it is changing, and
// the person watches and drives the same device in the thread's Device tab.
// The device is a result of kind `device` (ref: the Limrun instance id) whose
// meta is everything the tab shows: platform, state, the app's details and
// the browser's stream credentials.
//
// Invariants:
// - A device is ephemeral; the branch is the source of truth. Limrun ends an
//   idle device itself (INACTIVITY), the agent stops it when the work is done,
//   and starting again rebuilds from the branch.
// - One device per thread and platform: start reuses this session's (the edge
//   labels every instance with the organization and session).
// - OpenComputer's Limrun key stays on the edge (POST and DELETE /work/devices,
//   services/managed-agents/src/http/api/devices.ts), which creates and deletes
//   instances and enforces the organization's limit. The agent holds only each
//   instance's own URL and token (the device's and its build sandbox's), used
//   with the keyless `lim … set-instance`; the browser gets only the stream
//   token (view, touch, type), from the result's meta.

import { z } from 'zod';
import { tool, type CalvinTool } from './tool.js';
import { answer, keyOf, said, type Work, workId } from './work.js';

/** Limrun deletes a device nobody has used for this long (set by the edge). */
export const INACTIVITY = '15m';
/** Starting waits for the device and its build sandbox to be ready. */
const START_TIMEOUT = 300_000;

const PLATFORMS = ['ios', 'android'] as const;
type Platform = (typeof PLATFORMS)[number];

const app = z
  .object({
    name: z.string().max(200).optional(),
    bundleId: z.string().max(300).optional().describe('Bundle id (iOS) or application id (Android)'),
    version: z.string().max(100).optional(),
    branch: z.string().max(300).optional().describe('The branch the build on the device came from'),
    commit: z.string().max(100).optional(),
    buildSeconds: z.number().nonnegative().optional(),
    note: z.string().max(1000).optional().describe('One line on what to try, or what this build changes'),
  })
  .describe('What runs on the device, as the person sees it in the Device tab');
type App = z.infer<typeof app>;

/** What the edge's `POST /work/devices` answers. */
interface Started {
  id: string;
  platform: Platform;
  apiUrl: string;
  token: string;
  adbUrl?: string;
  stream: { url: string; token: string };
  build: { kind: 'xcode' | 'gradle'; id: string; apiUrl: string; token: string; attached: boolean } | null;
  buildError?: string;
}

/** What a device result's meta holds; the web reads it (web/src/surface/ui/DevicePanel.tsx). */
export interface DeviceMeta {
  provider: 'limrun';
  platform: Platform;
  state: 'ready' | 'ended';
  startedAt: number;
  endedAt?: number;
  app?: App;
  stream?: { url: string; token: string };
}

const NAMES: Record<Platform, string> = { ios: 'iPhone', android: 'Android' };

export function deviceTool(w: Work): CalvinTool {
  // The devices this session started, by instance id: what update and stop publish again.
  const mine = new Map<string, DeviceMeta>();
  const publish = (id: string, m: DeviceMeta, key: string) =>
    w.api.call('PUT', `/work/results/${workId('res')}`, {
      body: { sid: w.session().id, kind: 'device', ref: id, title: [NAMES[m.platform], m.app?.name].filter(Boolean).join(' · '), meta: m },
      key,
    });
  const pick = (id?: string) => {
    if (id) return mine.has(id) ? id : undefined;
    return [...mine].reverse().find(([, m]) => m.state === 'ready')?.[0];
  };

  return tool(
    'device',
    'A cloud iOS simulator or Android emulator (Limrun) for building, testing and recording the app this thread changes; the person watches and drives the same ' +
      'device live in the thread\'s Device tab. `start` returns the device and a cloud build sandbox attached to it (Xcode for iOS, Gradle for Android), ' +
      'reusing this thread\'s if they run, with the `lim` commands that select them; pass `app` there or with `update` after each build so the tab shows what ' +
      'runs (name, bundle id, branch, commit, build time, a note on what to try). `stop` when the work is done: a device is ephemeral, it ends after ' +
      `${INACTIVITY} unused, and you rebuild it from the branch when needed. An organization runs at most a few devices at once.\n` +
      'Drive it with the `lim` CLI (preinstalled; if missing, `npm install --global lim`) after the `set-instance` commands start gives: `lim ios screenshot`, `lim ios ax tree`, `lim ios tap`, ' +
      '`lim ios type`, `lim ios record start|stop -o demo.mp4` (Android: `lim android …`). Build in the sandbox from the project directory (`lim xcode build`, ' +
      '`lim gradle build`): every build installs and launches on the device. Send recordings and screenshots to the person with send_file.',
    {
      action: z.enum(['start', 'update', 'stop']),
      platform: z.enum(PLATFORMS).optional().describe('For start; default ios'),
      id: z.string().max(200).optional().describe('For update and stop: the instance id; default the device this thread started last'),
      app: app.optional(),
    },
    async ({ action, platform = 'ios', id, app: a }, tc) => {
      if (action === 'start')
        return answer('no device started', async () => {
          const d = (await w.api.call('POST', '/work/devices', { body: { platform }, timeout: START_TIMEOUT })) as Started;
          const was = mine.get(d.id);
          const m: DeviceMeta = {
            provider: 'limrun',
            platform,
            state: 'ready',
            startedAt: was?.state === 'ready' ? was.startedAt : Date.now(),
            ...((a ?? was?.app) ? { app: { ...was?.app, ...a } } : {}),
            stream: d.stream,
          };
          mine.set(d.id, m);
          await publish(d.id, m, keyOf(tc));
          return JSON.stringify(started(d));
        });
      const at = pick(id);
      if (!at) return said(id ? `${id} is not a device this thread started` : 'this thread has no running device; start one', true);
      const m = mine.get(at)!;
      if (action === 'update')
        return answer('device not updated', async () => {
          const next = { ...m, app: { ...m.app, ...a } };
          mine.set(at, next);
          await publish(at, next, keyOf(tc));
          return `Updated what the Device tab shows for ${at}.`;
        });
      return answer('device not stopped', async () => {
        await w.api.call('DELETE', `/work/devices/${encodeURIComponent(at)}`, { query: { platform: m.platform } });
        const { stream: _, ...rest } = m;
        const next: DeviceMeta = { ...rest, state: 'ended', endedAt: Date.now() };
        mine.set(at, next);
        await publish(at, next, keyOf(tc));
        return `Stopped ${at}; start again to rebuild it from the branch.`;
      });
    },
  ) as CalvinTool;
}

const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** The start reply: the device, its build sandbox and the keyless `lim` commands that select them. */
function started(d: Started) {
  const pl = d.platform;
  const select = [`lim ${pl} set-instance --api-url ${q(d.apiUrl)} --token ${q(d.token)}${d.adbUrl ? ` --adb-websocket-url ${q(d.adbUrl)}` : ''}`];
  if (d.build) select.push(`lim ${d.build.kind} set-instance --api-url ${q(d.build.apiUrl)} --token ${q(d.build.token)}`);
  const build = d.build
    ? {
        kind: d.build.kind,
        id: d.build.id,
        attached: d.build.attached,
        how: d.build.attached
          ? `from the project directory: lim ${d.build.kind} build${d.build.kind === 'xcode' ? ' .' : ''}; every successful build installs and launches on the device`
          : `the sandbox is not attached to the device: run start again (it reuses both and attaches them), or build with lim ${d.build.kind} build and install the result`,
      }
    : { error: `no build sandbox: ${d.buildError ?? 'unknown'}; run start again to retry` };
  return {
    id: d.id,
    platform: pl,
    state: 'ready',
    select,
    build,
    drive: `lim ${pl} screenshot | ax tree | tap | type | record start, then record stop -o demo.mp4 (send it with send_file)`,
    shownIn: 'the thread\'s Device tab',
    note: 'These tokens drive only this device and sandbox, and end with them.',
  };
}
