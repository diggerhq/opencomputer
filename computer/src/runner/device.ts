// `device` (work 002 in native-apps-ws): a thread's agent starts a simulator,
// emulator or macOS virtual machine on Limrun to build, test and record the app it is changing, and
// the person watches and drives the same device in the thread's Device tab.
// The device is a result of kind `device` (ref: the Limrun instance id) whose
// meta is everything the tab shows: platform, state, the app's details and
// the browser's stream credentials.
//
// Invariants:
// - A device is ephemeral; the branch is the source of truth. Limrun ends an
//   idle device itself (INACTIVITY), the agent stops it when the work is done,
//   the edge stops it when its thread is done or deleted, a person may stop it
//   from the Device tab, the runner stops this session's when the session is
//   suspended (endDevices), and starting again rebuilds from the branch. A turn
//   ending does not stop it: the person may be trying the build on it.
// - One device per thread and platform: start reuses this session's (the edge
//   labels every instance with the organization and session). An iPhone and a
//   Mac in one thread share its Xcode sandbox, attached to both: each build
//   names its SDK (iphonesimulator or macosx) and installs on that device.
// - OpenComputer's Limrun key stays on the edge (POST and DELETE /work/devices,
//   services/managed-agents/src/http/api/devices.ts), which creates and deletes
//   instances and enforces the organization's limit. The agent holds only each
//   instance's own URL and token (the device's and its build sandbox's); the
//   browser gets only the stream token (view, touch, type), from the result's meta.
// - The instances are pinned by environment (`pin`: LIM_<KIND>_INSTANCE_URL
//   and _TOKEN in every command of the session, session-secrets.ts `layer`),
//   not by `lim … set-instance`, which pins per git worktree: a build in another
//   directory would find no pin and create an unmanaged sandbox. An env pin is
//   never replaced, and builds pass --no-create, so a lost one errors instead.
// - An iOS device is one Limrun model (`model`: iPhone, iPad, Apple Watch, iPhone Duo…); starting
//   another model replaces the thread's iOS device (the edge deletes the old one), so the pin and
//   the result follow the new one. A watch build names --sdk watchsimulator.

import { z } from 'zod';
import { log } from '../log.js';
import { tool, type CalvinTool } from './tool.js';
import { mintId } from '../session-ids.js';
import { answer, keyOf, mutate, refusal, said, type Work } from './work.js';

/** Limrun deletes a device nobody has used for this long (set by the edge). */
export const INACTIVITY = '5m';
/** Starting waits for the device and its build sandbox to be ready. */
const START_TIMEOUT = 300_000;

const PLATFORMS = ['ios', 'android', 'macos'] as const;
type Platform = (typeof PLATFORMS)[number];
/** Limrun's iOS simulator models (the edge's IOS_MODELS), with what each is called. */
const MODELS = {
  iphone: 'iPhone 16 Pro',
  'iphone-se': 'iPhone SE',
  'iphone-17e': 'iPhone 17e',
  'iphone-16-pro-max': 'iPhone 16 Pro Max',
  'ipad-pro-13': 'iPad Pro 13-inch',
  'iphone-duo': 'iPhone Duo',
  ipad: 'iPad Pro 11-inch',
  watch: 'Apple Watch',
} as const;
type Model = keyof typeof MODELS;
const MODEL_IDS = Object.keys(MODELS) as [Model, ...Model[]];
const OS_VERSIONS = ['17', '18', '26', '27'] as const;

const app = z
  .object({
    name: z.string().max(200).optional(),
    bundleId: z.string().max(300).optional().describe('Bundle id (iOS, macOS) or application id (Android)'),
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
  model?: Model;
  osVersion?: string;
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
  /** iOS: the simulator model, and its major iOS version when one was asked for. */
  model?: Model;
  osVersion?: string;
  state: 'ready' | 'ended';
  startedAt: number;
  endedAt?: number;
  app?: App;
  stream?: { url: string; token: string };
}

const NAMES: Record<Platform, string> = { ios: 'iPhone', android: 'Android', macos: 'Mac' };
const BUILD_KIND: Record<Platform, 'xcode' | 'gradle'> = { ios: 'xcode', android: 'gradle', macos: 'xcode' };
/** The build that installs and launches on each platform's device; the Xcode ones name their SDK, as iOS and macOS share the sandbox. */
const BUILD_CMD: Record<Platform, string> = {
  ios: 'lim xcode build . --sdk iphonesimulator --no-create',
  android: 'lim gradle build --no-create',
  macos: 'lim xcode build --sdk macosx --no-create',
};
/** The build command for a device: an Apple Watch builds for the watch simulator. */
const buildCmd = (pl: Platform, model?: Model) => (pl === 'ios' && model === 'watch' ? BUILD_CMD.ios.replace('iphonesimulator', 'watchsimulator') : BUILD_CMD[pl]);
/** What the person calls a device: its model on iOS. */
const nameOf = (m: { platform: Platform; model?: Model }) => (m.model ? MODELS[m.model] : NAMES[m.platform]);
/** How to drive each platform's device with `lim`. */
const DRIVE: Record<Platform, string> = {
  ios: 'lim ios screenshot | ax tree | tap | type | record start, then record stop -o demo.mp4 (send it with send_file)',
  android: 'lim android screenshot | ax tree | tap | type | record start, then record stop -o demo.mp4 (send it with send_file)',
  macos:
    'lim macos screenshot shot.jpg | tap X Y (a click; --right for a context menu) | type TEXT [--enter] | press-key | scroll | ax tree | ' +
    'record start, then record stop -o demo.mp4 (send it with send_file) | app-log <bundle id> [--follow]',
};

/** Sets (or, with `{}`, drops) a layer of variables in every later command of the session. */
export type Pin = (layer: string, vars: Record<string, string>) => void;

/** The variables that point `lim` at a started device and its build sandbox. */
export function pinVars(d: Started): Record<string, string> {
  const P = d.platform.toUpperCase();
  return {
    [`LIM_${P}_INSTANCE_URL`]: d.apiUrl,
    [`LIM_${P}_INSTANCE_TOKEN`]: d.token,
    ...(d.adbUrl ? { LIM_ANDROID_INSTANCE_ADB_URL: d.adbUrl } : {}),
    ...(d.build ? { [`LIM_${d.build.kind.toUpperCase()}_INSTANCE_URL`]: d.build.apiUrl, [`LIM_${d.build.kind.toUpperCase()}_INSTANCE_TOKEN`]: d.build.token } : {}),
  };
}

/** Whether this process started a device: only then does `endDevices` call the edge. */
let startedHere = false;

/**
 * The session ends (suspended): stop every device of the session through the edge, which marks
 * their results ended, whichever runner process started them. Best effort: logged, never throws.
 */
export async function endDevices(w: Work): Promise<void> {
  if (!startedHere) return;
  try {
    const r = (await w.api.call('DELETE', '/work/devices', { timeout: 8_000 })) as { stopped?: string[] };
    startedHere = false;
    log.info(`devices stopped as the session ends: ${r?.stopped?.join(', ') || 'none running'}`);
  } catch (e) {
    log.warn(`devices not stopped as the session ends: ${refusal(e)}`);
  }
}

export function deviceTool(w: Work, pin?: Pin): CalvinTool {
  // The devices this session started, by instance id: what update and stop publish again.
  const mine = new Map<string, DeviceMeta>();
  const publish = (id: string, m: DeviceMeta, key: string) =>
    mutate(w, 'result.add', { resultId: mintId('res'), sid: w.session().id, kind: 'device', ref: id, title: [nameOf(m), m.app?.name].filter(Boolean).join(' · '), meta: { ...m } }, { key });
  const pick = (id?: string) => {
    if (id) return mine.has(id) ? id : undefined;
    return [...mine].reverse().find(([, m]) => m.state === 'ready')?.[0];
  };

  return tool(
    'device',
    'A cloud iOS simulator, Android emulator or macOS virtual machine (Limrun) for building, testing and recording the app this thread changes (`macos` for a Mac ' +
      'desktop app); the person watches and drives the same device live in the thread\'s Device tab. `start` returns the device and a cloud build sandbox attached ' +
      'to it (Xcode for iOS and macOS, one sandbox shared by both; Gradle for Android), reusing this thread\'s if they run, and pins both in every later command of ' +
      'this session (LIM_IOS_INSTANCE_URL and _TOKEN, LIM_XCODE_INSTANCE_URL and _TOKEN; LIM_MACOS_…, Android and Gradle alike), from any directory; pass `app` there or with `update` after each build so the tab shows what ' +
      'runs (name, bundle id, branch, commit, build time, a note on what to try). `stop` when the work is done: a device is ephemeral, it ends after ' +
      `${INACTIVITY} unused and when the thread is done, and you rebuild it from the branch when needed. An organization runs at most a few devices at once.\n` +
      `iOS models (\`model\`, default iphone, an iPhone 16 Pro): ${MODEL_IDS.join(', ')}; ipad and ipad-pro-13 are iPads, watch an Apple Watch (watchOS; build ` +
      'with --sdk watchsimulator), iphone-duo an iPhone Duo. `osVersion` picks the major iOS version (iphone runs 18, 26 and 27; ipad 26 and 27; watch ' +
      '26; the others 27). A thread has one iOS device: starting another model or version replaces it, attached to the same Xcode sandbox.\n' +
      'Drive it with the `lim` CLI (preinstalled; if missing, `npm install --global lim`): `lim ios screenshot`, `lim ios ax tree`, `lim ios tap`, ' +
      '`lim ios type`, `lim ios record start|stop -o demo.mp4` (Android: `lim android …`; macOS: `lim macos screenshot shot.jpg`, `tap X Y` to click, `type`, ' +
      '`record`, `app-log <bundle id>`). Build in the sandbox from the project directory (iOS `lim xcode build . --sdk iphonesimulator --no-create`, macOS ' +
      '`lim xcode build --sdk macosx --no-create`, `lim gradle build --no-create`): every build installs and launches on the device. Never run `lim … create` ' +
      '(`lim macos create` included), `set-instance`, or a build without --no-create: ' +
      'they would make an instance outside this thread, billed and never cleaned up; if a command finds no instance, run start again. ' +
      'Send recordings and screenshots to the person with send_file.',
    {
      action: z.enum(['start', 'update', 'stop']),
      platform: z.enum(PLATFORMS).optional().describe('For start; default ios'),
      model: z.enum(MODEL_IDS).optional().describe('For start on ios: the simulator model; default iphone'),
      osVersion: z.enum(OS_VERSIONS).optional().describe("For start on ios: the major iOS version; default Limrun's for the model"),
      id: z.string().max(200).optional().describe('For update and stop: the instance id; default the device this thread started last'),
      app: app.optional(),
    },
    async ({ action, platform = 'ios', model, osVersion, id, app: a }, tc) => {
      if (action === 'start') {
        if ((model || osVersion) && platform !== 'ios') return said('model and osVersion are for platform ios', true);
        return answer('no device started', async () => {
          const d = (await w.api.call('POST', '/work/devices', { body: { platform, model, osVersion }, timeout: START_TIMEOUT })) as Started;
          const was = mine.get(d.id);
          // The edge replaced this thread's device of the platform (another iOS model): its result ends.
          for (const [i, o] of mine)
            if (i !== d.id && o.platform === platform && o.state === 'ready') {
              const { stream: _, ...rest } = o;
              const ended: DeviceMeta = { ...rest, state: 'ended', endedAt: Date.now() };
              mine.set(i, ended);
              await publish(i, ended, keyOf(tc, i));
            }
          const m: DeviceMeta = {
            provider: 'limrun',
            platform,
            ...(d.model ? { model: d.model } : {}),
            ...(d.osVersion ? { osVersion: d.osVersion } : {}),
            state: 'ready',
            startedAt: was?.state === 'ready' ? was.startedAt : Date.now(),
            ...((a ?? was?.app) ? { app: { ...was?.app, ...a } } : {}),
            stream: d.stream,
          };
          mine.set(d.id, m);
          startedHere = true;
          pin?.(`device-${platform}`, pinVars(d));
          await publish(d.id, m, keyOf(tc));
          const shared = [...mine].find(([i, o]) => i !== d.id && o.state === 'ready' && o.platform !== platform && BUILD_KIND[o.platform] === BUILD_KIND[platform]);
          return JSON.stringify(started(d, !!pin, shared?.[1].platform));
        });
      }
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
        pin?.(`device-${m.platform}`, {});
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

/**
 * The start reply: the device and its build sandbox, pinned in the session's environment
 * (`pinned`), else the keyless `lim` exports that select them, to prefix commands with.
 */
function started(d: Started, pinned: boolean, shares?: Platform) {
  const pl = d.platform;
  const vars = pinVars(d);
  const select = pinned
    ? { pinned: `${Object.keys(vars).join(', ')} are set in every command of this session from now on: lim targets this device and sandbox from any directory` }
    : { select: `prefix lim commands with: export ${Object.entries(vars).map(([k, v]) => `${k}=${q(v)}`).join(' ')};` };
  const kind = BUILD_KIND[pl];
  const build = d.build
    ? {
        kind: d.build.kind,
        id: d.build.id,
        attached: d.build.attached,
        how: d.build.attached
          ? `from the project directory: ${buildCmd(pl, d.model)}; every successful build installs and launches on the device`
          : `the sandbox is not attached to the device: run start again (it reuses both and attaches them), or build with ${buildCmd(pl, d.model)} and install the result`,
        ...(shares
          ? {
              shared:
                `this thread's ${NAMES[shares]} (${shares}) is attached to the same Xcode sandbox: always name the SDK, --sdk macosx for the Mac app and ` +
                '--sdk iphonesimulator for the iOS app (watchsimulator on an Apple Watch); each build installs only on the device of its SDK',
            }
          : {}),
      }
    : { error: `no build sandbox: ${d.buildError ?? 'unknown'}; run start again to retry (never build without --no-create: lim ${kind} build would create an unmanaged sandbox)` };
  return {
    id: d.id,
    platform: pl,
    ...(d.model ? { model: d.model, device: MODELS[d.model] } : {}),
    ...(d.osVersion ? { osVersion: d.osVersion } : {}),
    state: 'ready',
    ...select,
    build,
    drive: DRIVE[pl],
    shownIn: 'the thread\'s Device tab',
    note: 'These tokens drive only this device and sandbox, and end with them. Do not run lim set-instance or create.',
  };
}
