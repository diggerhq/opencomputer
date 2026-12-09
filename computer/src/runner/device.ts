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
// - One device per thread and platform: start reuses the one labelled with
//   this session (Limrun's reuseIfExists).
// - The browser gets only `status.streamToken` (view, touch, type), never the
//   instance's control token or the organization's key.
// - v1 reads the organization's LIM_API_KEY from the session's secrets; the
//   target shape keeps it on the host behind a relay, like build offload
//   (work 136), with this tool's interface unchanged.

import { z } from 'zod';
import { tool, type CalvinTool } from './tool.js';
import { answer, keyOf, said, type Work, workId } from './work.js';

export const LIMRUN_API = 'https://api.limrun.com';
export const LIMRUN_KEY = 'LIM_API_KEY';
/** Limrun deletes a device nobody has used for this long. */
export const INACTIVITY = '15m';
/** And any device after this long, whatever happens here. */
export const HARD_TIMEOUT = '4h';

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

/** A Limrun instance, the fields used here. */
interface Instance {
  metadata: { id: string };
  status: { state: string; apiUrl?: string; endpointWebSocketUrl?: string; streamToken?: string; errorMessage?: string };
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

export interface LimrunDeps {
  /** The organization's Limrun key, read when a call runs: secrets change during a session. */
  key(): string | undefined;
  fetch?: typeof fetch;
  base?: string;
}

const LABEL = 'opencomputer-session';
const NAMES: Record<Platform, string> = { ios: 'iPhone', android: 'Android' };

export function deviceTool(w: Work, lim: LimrunDeps): CalvinTool {
  const call = async (method: string, p: string, body?: unknown): Promise<unknown> => {
    const key = lim.key();
    if (!key) throw new Error(`no Limrun key: the organization's secret ${LIMRUN_KEY} is not set`);
    const r = await (lim.fetch ?? fetch)(`${lim.base ?? LIMRUN_API}${p}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (r.status === 404 && method === 'DELETE') return null;
    if (!r.ok) throw new Error(`Limrun answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return r.status === 204 ? null : r.json();
  };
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
      'device live in the thread\'s Device tab. `start` returns its instance id (reusing this thread\'s device if one runs); pass `app` there or with `update` ' +
      'after each build so the tab shows what runs (name, bundle id, branch, commit, build time, a note on what to try). `stop` when the work is done: a device is ' +
      `ephemeral, Limrun ends it after ${INACTIVITY} unused, and you rebuild it from the branch when needed.\n` +
      'Drive it with the `lim` CLI (`npx -y lim`, authenticated by LIM_API_KEY), naming the device with `--id <id>`: `lim ios screenshot`, `lim ios ax tree`, ' +
      '`lim ios tap`, `lim ios type`, `lim ios record start|stop -o demo.mp4` (Android: `lim android …`). Build iOS apps in a cloud Xcode sandbox attached to ' +
      'it (`lim xcode create`, `lim ios attach-xcode`, `lim xcode build`): every build installs and launches on the device. `lim skills install` adds the full guide. ' +
      'Send recordings and screenshots to the person with send_file.',
    {
      action: z.enum(['start', 'update', 'stop']),
      platform: z.enum(PLATFORMS).optional().describe('For start; default ios'),
      id: z.string().max(200).optional().describe('For update and stop: the instance id; default the device this thread started last'),
      app: app.optional(),
    },
    async ({ action, platform = 'ios', id, app: a }, tc) => {
      if (action === 'start')
        return answer('no device started', async () => {
          const sid = w.session().id;
          const q = new URLSearchParams({ reuseIfExists: 'true', wait: 'true' });
          const inst = (await call('POST', `/v1/${platform}_instances?${q}`, {
            metadata: { displayName: `OpenComputer ${sid}`, labels: { [LABEL]: sid } },
            spec: { inactivityTimeout: INACTIVITY, hardTimeout: HARD_TIMEOUT },
          })) as Instance;
          const s = inst.status;
          if (s.state !== 'ready' || !s.endpointWebSocketUrl || !s.streamToken)
            throw new Error(`the device is ${s.state}${s.errorMessage ? `: ${s.errorMessage}` : ''}`);
          const iid = inst.metadata.id;
          const was = mine.get(iid);
          const m: DeviceMeta = {
            provider: 'limrun',
            platform,
            state: 'ready',
            startedAt: was?.state === 'ready' ? was.startedAt : Date.now(),
            ...((a ?? was?.app) ? { app: { ...was?.app, ...a } } : {}),
            stream: { url: s.endpointWebSocketUrl, token: s.streamToken },
          };
          mine.set(iid, m);
          await publish(iid, m, keyOf(tc));
          return JSON.stringify({ id: iid, platform, state: 'ready', drive: `lim ${platform} <command> --id ${iid}`, shownIn: 'the thread\'s Device tab' });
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
        await call('DELETE', `/v1/${m.platform}_instances/${encodeURIComponent(at)}`);
        const { stream: _, ...rest } = m;
        const next: DeviceMeta = { ...rest, state: 'ended', endedAt: Date.now() };
        mine.set(at, next);
        await publish(at, next, keyOf(tc));
        return `Stopped ${at}; start again to rebuild it from the branch.`;
      });
    },
  ) as CalvinTool;
}
