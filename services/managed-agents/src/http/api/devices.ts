// `POST /work/devices` and `DELETE /work/devices[/{id}]` (work 002 in native-apps-ws): a session's
// agent starts and stops a cloud iOS simulator, Android emulator or macOS virtual machine on
// OpenComputer's Limrun account, following Limrun's sandboxed-agents model. The runner's `device` tool
// (computer/src/runner/device.ts) is their caller. A person stops the device a device result
// shows with `POST /work/results/{id}/stop` (the Device tab's Stop), and marking a thread done
// or deleting it stops its devices (`endSessionDevices`, after the reply).
//
// Invariants:
// - LIM_API_KEY stays here. The agent gets only each instance's own `apiUrl` and `token` (the
//   device's and its build sandbox's), which drive that one instance and cannot create, list or
//   delete anything; the browser later gets only the stream token, from the device result.
// - Every instance is labelled with the organization and the session; start reuses this session's
//   device of that platform (Limrun's reuseIfExists), and stop deletes only an instance whose
//   labels name the caller's organization and session (a person's: the session of a result they
//   may read).
// - iOS and macOS share the session's one Xcode sandbox (same labels, reused), attached to both;
//   stopping one of them detaches it and keeps the sandbox while the other runs.
// - A stop the agent did not make (a person's, a thread done) marks the device's result `ended`
//   itself, as the platform, as the tool's `stop` does.
// - An iOS device runs one Limrun model (iPhone, iPad, Apple Watch, iPhone Duo…), labelled with it
//   and its iOS version when one was asked for: Limrun's reuse matches labels, not the model, so a
//   start that names another model or version than the session's running iOS device deletes that one
//   and creates the new one, attached to the same Xcode sandbox.
// - At most DEVICES_PER_ORG devices run at once per organization, counted from Limrun by label.
//   The count and the create are not atomic: two starts at the same moment can both pass.
// - Free during beta; every start and stop is one `device.*` telemetry event and one log line,
//   what billing will read.

import type { OrgRpc } from "../../actors/org/contract.js";
import { isPerson, platformPrincipal, type Principal } from "../../auth/principal.js";
import { gatewayTelemetry, type TelemetryEnv } from "../../telemetry/gateway.js";
import type { Reply } from "./reply.js";
import { asObject, bodyOf } from "./request-body.js";
import { answerWork, type QueryOf, type StartedDevice } from "./work-operations.js";

export interface DevicesEnv extends TelemetryEnv {
  /** OpenComputer's Limrun API key (a secret); unset: devices are off on this server. */
  LIM_API_KEY?: string;
}

export const LIMRUN_API = "https://api.limrun.com";
/** Devices one organization may run at once. */
export const DEVICES_PER_ORG = 2;
/** Limrun deletes an instance nobody has used for this long, and any instance after HARD_TIMEOUT. */
export const INACTIVITY = "5m";
export const HARD_TIMEOUT = "4h";
export const ORG_LABEL = "opencomputer-org";
export const SESSION_LABEL = "opencomputer-session";
export const MODEL_LABEL = "opencomputer-model";
export const OS_LABEL = "opencomputer-os";

/** The iOS simulator models Limrun runs (its `spec.model`); iphone is an iPhone 16 Pro. */
export const IOS_MODELS = ["iphone", "iphone-se", "iphone-17e", "iphone-16-pro-max", "ipad-pro-13", "iphone-duo", "ipad", "watch"] as const;
export type IosModel = (typeof IOS_MODELS)[number];
/** Major OS versions Limrun's OSVersion clue takes; which model runs which, Limrun checks. */
export const IOS_VERSIONS = ["17", "18", "26", "27"] as const;

export type Platform = "ios" | "android" | "macos";
const PLATFORMS: readonly Platform[] = ["ios", "android", "macos"];
/** The build sandbox of each platform, and the path on it that attaches the device. */
const BUILD = {
  ios: { kind: "xcode", attach: "simulator" },
  android: { kind: "gradle", attach: "emulator" },
  macos: { kind: "xcode", attach: "macos" },
} as const;
/** The build sandbox kinds, each once (iOS and macOS share Xcode). */
const KINDS = [...new Set(PLATFORMS.map((pl) => BUILD[pl].kind))];
const BAD_PLATFORM = "platform is ios, android or macos.";
const BAD_MODEL = `model is one of ${IOS_MODELS.join(", ")}, for platform ios.`;
const BAD_VERSION = `osVersion is one of ${IOS_VERSIONS.join(", ")}, for platform ios.`;
const LIVE = new Set(["creating", "assigned", "ready"]);
const INSTANCE_ID = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,199}$/;

/** A Limrun instance, the fields used here. */
interface Instance {
  metadata: { id: string; labels?: Record<string, string> };
  status: { state: string; apiUrl?: string; token?: string; endpointWebSocketUrl?: string; streamToken?: string; adbWebSocketUrl?: string; errorMessage?: string };
}

class LimrunError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function limrun(key: string) {
  return async <T>(method: string, path: string, body?: unknown): Promise<T | null> => {
    const r = await fetch(`${LIMRUN_API}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (r.status === 404 && method !== "POST") return null;
    if (!r.ok) throw new LimrunError(r.status, `Limrun answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
    // Limrun answers a DELETE with 200 and no body: parsing it as JSON threw after the delete had happened.
    const text = await r.text();
    return text.trim() ? (JSON.parse(text) as T) : null;
  };
}

const selector = (labels: Record<string, string>) => encodeURIComponent(Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(","));

/** Who is asking: only a session's own agent, which names its organization and session. */
function caller(p: Principal, out: Reply): { org: string; sid: string } | Response {
  if (p.kind !== "agent" || !p.session) return out.error(403, "forbidden", "Only a session's agent starts or stops a device.", { reason: "agents_only" });
  return { org: p.org, sid: p.session };
}

const unavailable = (out: Reply) => out.error(409, "feature_unavailable", "Devices are not enabled on this server.", { feature: "devices" });

/** One `device.*` fact: a telemetry event (sent after the response) and a Workers Logs line. */
function usage(env: DevicesEnv, who: { org: string; sid: string }, name: "device.started" | "device.stopped", data: Record<string, string | number | boolean>, waitUntil?: (p: Promise<unknown>) => void) {
  console.log(JSON.stringify({ level: "info", event: name, org_id: who.org, session_id: who.sid, at: Date.now(), ...data }));
  const t = gatewayTelemetry(env, { service: "edge", base: { org_id: who.org, conversation_id: who.sid } });
  t.emit(name, { data });
  const sent = t.done();
  if (waitUntil) waitUntil(sent);
}

/** `POST /work/devices { platform }`: start (or reuse) this session's device and its build sandbox. */
export async function startDevice(request: Request, env: DevicesEnv, p: Principal, out: Reply, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
  const who = caller(p, out);
  if (who instanceof Response) return who;
  const key = env.LIM_API_KEY?.trim();
  if (!key) return unavailable(out);
  const parsed = await bodyOf(request);
  if ("error" in parsed) return out.error(...parsed.error);
  const body = asObject(parsed.value);
  const platform = (body?.platform ?? "ios") as Platform;
  if (!PLATFORMS.includes(platform)) return out.error(400, "invalid_request", BAD_PLATFORM, { field: "platform" });
  const asked = body?.model as IosModel | undefined;
  const os = body?.osVersion as string | undefined;
  if (asked !== undefined && (platform !== "ios" || !IOS_MODELS.includes(asked))) return out.error(400, "invalid_request", BAD_MODEL, { field: "model" });
  if (os !== undefined && (platform !== "ios" || !(IOS_VERSIONS as readonly string[]).includes(os))) return out.error(400, "invalid_request", BAD_VERSION, { field: "osVersion" });
  const model = platform === "ios" ? (asked ?? "iphone") : undefined;
  const lim = limrun(key);
  const labels = { [ORG_LABEL]: who.org, [SESSION_LABEL]: who.sid };
  try {
    // The organization's running devices; this session's of this platform is reused, so it does not count.
    const running = (await Promise.all(PLATFORMS.map(async (pl) => {
      const list = (await lim<Instance[]>("GET", `/v1/${pl}_instances?labelSelector=${selector({ [ORG_LABEL]: who.org })}&limit=100`)) ?? [];
      return list.filter((i) => LIVE.has(i.status.state)).map((i) => ({ platform: pl, session: i.metadata.labels?.[SESSION_LABEL], id: i.metadata.id, labels: i.metadata.labels ?? {} }));
    }))).flat();
    const own = running.find((d) => d.platform === platform && d.session === who.sid);
    // An iOS device is reused when it runs the model (unlabelled: an iPhone, from before models) and the version asked for,
    // by its own labels; otherwise the new one is labelled with its model and version.
    const same = !!own && (!model || ((own.labels[MODEL_LABEL] ?? "iphone") === model && (os === undefined || own.labels[OS_LABEL] === os)));
    const want: Record<string, string> = !model ? labels : same ? own!.labels : { ...labels, [MODEL_LABEL]: model, ...(os ? { [OS_LABEL]: os } : {}) };
    if (own && !same) {
      // Another model or version than the running one: replace it (one iOS device per session).
      await lim("DELETE", `/v1/${platform}_instances/${encodeURIComponent(own.id)}`);
      usage(env, who, "device.stopped", { platform, instance_id: own.id, by: "replaced" }, waitUntil);
      running.splice(running.indexOf(own), 1);
    }
    if (!own && running.length >= DEVICES_PER_ORG) {
      return out.error(429, "device_limit", `Your organization already runs ${running.length} devices, the most it may run at once (${DEVICES_PER_ORG}); stop one before starting another.`, {
        reason: "device_limit", limit: DEVICES_PER_ORG, retryable: false,
      });
    }
    const create = (kind: string, extra: { labels?: Record<string, string>; spec?: Record<string, unknown> } = {}) =>
      lim<Instance>("POST", `/v1/${kind}_instances?reuseIfExists=true&wait=true`, {
        metadata: { displayName: `OpenComputer ${who.sid}`, labels: extra.labels ?? labels },
        spec: { inactivityTimeout: INACTIVITY, hardTimeout: HARD_TIMEOUT, ...extra.spec },
      });
    const { kind, attach } = BUILD[platform];
    const pick = model ? { labels: want, spec: { model, ...(os ? { clues: [{ kind: "OSVersion", osVersion: os }] } : {}) } } : {};
    // The build sandbox is a help, not the device: without one the device still starts.
    const [device, build] = await Promise.all([create(platform, pick), create(kind).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))))]);
    const s = device?.status;
    if (!device || !s || s.state !== "ready" || !s.apiUrl || !s.token || !s.endpointWebSocketUrl || !s.streamToken) {
      return out.error(502, "device_failed", `The device is ${s?.state ?? "missing"}${s?.errorMessage ? `: ${s.errorMessage}` : ""}.`, { retryable: true });
    }
    let buildOut: StartedDevice["build"] = null;
    let buildError: string | undefined;
    if (build instanceof Error || !build?.status.apiUrl || !build.status.token || build.status.state !== "ready") {
      buildError = build instanceof Error ? build.message : `the ${kind} sandbox is ${build?.status.state ?? "missing"}`;
    } else {
      // Attach on the sandbox itself (its token, the device's pair): every successful build then installs and launches.
      const attached = await fetch(`${build.status.apiUrl}/${attach}`, {
        method: "POST",
        headers: { authorization: `Bearer ${build.status.token}`, "content-type": "application/json" },
        body: JSON.stringify({ apiUrl: s.apiUrl, token: s.token }),
      }).then(async (r) => (await r.body?.cancel().catch(() => undefined), r.ok), () => false);
      buildOut = { kind, id: build.metadata.id, apiUrl: build.status.apiUrl, token: build.status.token, attached };
    }
    usage(env, who, "device.started", {
      platform, instance_id: device.metadata.id, reused: own?.id === device.metadata.id, ...(model ? { model } : {}), ...(buildOut ? { build_id: buildOut.id, attached: buildOut.attached } : {}),
    }, waitUntil);
    return answerWork(out, "work.device.start", {
      id: device.metadata.id,
      platform,
      ...(model ? { model } : {}),
      ...(want[OS_LABEL] ? { osVersion: want[OS_LABEL] } : {}),
      apiUrl: s.apiUrl,
      token: s.token,
      ...(s.adbWebSocketUrl ? { adbUrl: s.adbWebSocketUrl } : {}),
      stream: { url: s.endpointWebSocketUrl, token: s.streamToken },
      build: buildOut,
      ...(buildError ? { buildError } : {}),
    });
  } catch (e) {
    return out.error(502, "device_failed", e instanceof Error ? e.message : String(e), { retryable: true });
  }
}

type Lim = ReturnType<typeof limrun>;
type Who = { org: string; sid: string };

/**
 * Delete a session's device of a platform when it is live, and the session's build sandboxes of
 * that platform; while the session runs a device of another platform on the same sandbox (iOS and
 * macOS on Xcode), the sandbox stays and only this device is detached. `null`: no such instance;
 * `false`: not this session's.
 */
async function removeDevice(lim: Lim, who: Who, platform: Platform, id: string): Promise<{ was: boolean; build?: string } | null | false> {
  const { kind, attach } = BUILD[platform];
  const device = await lim<Instance>("GET", `/v1/${platform}_instances/${encodeURIComponent(id)}`);
  if (!device) return null;
  const labels = device.metadata.labels ?? {};
  if (labels[ORG_LABEL] !== who.org || labels[SESSION_LABEL] !== who.sid) return false;
  const was = LIVE.has(device.status.state);
  const mine = selector({ [ORG_LABEL]: who.org, [SESSION_LABEL]: who.sid });
  const live = async (k: string) => ((await lim<Instance[]>("GET", `/v1/${k}_instances?labelSelector=${mine}&limit=100`)) ?? []).filter((i) => LIVE.has(i.status.state));
  const sharing = PLATFORMS.filter((pl) => pl !== platform && BUILD[pl].kind === kind);
  const [builds, others] = await Promise.all([live(kind), Promise.all(sharing.map(live)).then((l) => l.flat())]);
  const keep = others.length > 0;
  await Promise.all([
    ...(was ? [lim("DELETE", `/v1/${platform}_instances/${encodeURIComponent(id)}`)] : []),
    ...builds.map((b) => (keep ? detach(b, attach) : lim("DELETE", `/v1/${kind}_instances/${encodeURIComponent(b.metadata.id)}`))),
  ]);
  return { was, ...(builds[0] && !keep ? { build: builds[0].metadata.id } : {}) };
}

/** Detach a device from a build sandbox the session keeps; best effort (a build only warns when its device is gone). */
function detach(build: Instance, attach: string): Promise<unknown> {
  if (!build.status.apiUrl || !build.status.token) return Promise.resolve();
  return fetch(`${build.status.apiUrl}/${attach}`, { method: "DELETE", headers: { authorization: `Bearer ${build.status.token}` } })
    .then((r) => r.body?.cancel().catch(() => undefined), () => undefined);
}

/** Delete every live device and build sandbox labelled with this session; the devices' ids. */
async function removeAll(env: DevicesEnv, lim: Lim, who: Who, by: string, waitUntil?: (p: Promise<unknown>) => void): Promise<string[]> {
  const mine = selector({ [ORG_LABEL]: who.org, [SESSION_LABEL]: who.sid });
  const live = async (kind: string) => ((await lim<Instance[]>("GET", `/v1/${kind}_instances?labelSelector=${mine}&limit=100`)) ?? []).filter((i) => LIVE.has(i.status.state)).map((i) => i.metadata.id);
  const [devices, builds] = await Promise.all([Promise.all(PLATFORMS.map(live)), Promise.all(KINDS.map(live))]);
  await Promise.all([
    ...PLATFORMS.flatMap((platform, i) => devices[i]!.map((id) => lim("DELETE", `/v1/${platform}_instances/${encodeURIComponent(id)}`))),
    ...KINDS.flatMap((kind, i) => builds[i]!.map((id) => lim("DELETE", `/v1/${kind}_instances/${encodeURIComponent(id)}`))),
  ]);
  PLATFORMS.forEach((platform, i) => {
    const build = builds[KINDS.indexOf(BUILD[platform].kind)]![0];
    for (const id of devices[i]!) usage(env, who, "device.stopped", { platform, instance_id: id, by, ...(build ? { build_id: build } : {}) }, waitUntil);
  });
  return devices.flat();
}

/** A device result's meta once its device ended: the tool's `stop` (DeviceMeta there), without the stream. */
function endedMeta(meta: unknown): Record<string, unknown> {
  const { stream: _, ...rest } = (asObject(meta) ?? {}) as Record<string, unknown>;
  return { ...rest, state: "ended", endedAt: Date.now() };
}

/** Mark ended, as the platform, the session's device results still `ready` (only those of `refs` when given). */
async function endResults(org: OrgRpc, who: Who, refs?: string[]): Promise<void> {
  const p = platformPrincipal(who.org);
  const thread = await org.thread(p, who.sid);
  const rows = (thread?.rows ?? []).filter((r) => r.kind === "result" && r.type === "device" && asObject(r.meta)?.state === "ready" && (!refs || refs.includes(String(r.ref))));
  await Promise.all(rows.map((r) => org.mutate(p, {
    name: "result.add",
    args: { resultId: r.id, sid: who.sid, kind: "device", ref: r.ref, title: r.title ?? undefined, meta: endedMeta(r.meta) },
  })));
}

/** `DELETE /work/devices/{id}?platform=`: stop this session's device and its build sandbox. */
export async function stopDevice(env: DevicesEnv, p: Principal, id: string, query: QueryOf<"work.device.stop">, out: Reply, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
  const who = caller(p, out);
  if (who instanceof Response) return who;
  const key = env.LIM_API_KEY?.trim();
  if (!key) return unavailable(out);
  const named = query.get("platform");
  const platform = (named ?? PLATFORMS.find((pl) => id.startsWith(`${pl}_`))) as Platform | undefined;
  if (!platform || !PLATFORMS.includes(platform)) return out.error(400, "invalid_request", BAD_PLATFORM, { field: "platform" });
  const notFound = () => out.error(404, "not_found", "No such device of this session.");
  if (!INSTANCE_ID.test(id)) return notFound();
  try {
    const r = await removeDevice(limrun(key), who, platform, id);
    if (r === false) return notFound();
    if (r?.was) usage(env, who, "device.stopped", { platform, instance_id: id, by: "agent", ...(r.build ? { build_id: r.build } : {}) }, waitUntil);
    return answerWork(out, "work.device.stop", { id, stopped: !!r?.was });
  } catch (e) {
    return out.error(502, "device_failed", e instanceof Error ? e.message : String(e), { retryable: true });
  }
}

/**
 * `DELETE /work/devices`: stop every device and build sandbox of this session, and mark its device
 * results ended. The runner's last call when its session ends, whatever process started them.
 */
export async function stopSessionDevices(env: DevicesEnv, p: Principal, org: () => OrgRpc, out: Reply, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
  const who = caller(p, out);
  if (who instanceof Response) return who;
  const key = env.LIM_API_KEY?.trim();
  if (!key) return unavailable(out);
  try {
    const stopped = await removeAll(env, limrun(key), who, "agent", waitUntil);
    await endResults(org(), who);
    return answerWork(out, "work.device.stop_all", { stopped });
  } catch (e) {
    return out.error(502, "device_failed", e instanceof Error ? e.message : String(e), { retryable: true });
  }
}

/**
 * `POST /work/results/{id}/stop`: a person stops the device a device result shows (the Device
 * tab's Stop). They must see the result; the instance's labels must name their organization and
 * the result's session. The result is marked ended, as the tool's `stop` marks it.
 */
export async function stopDeviceResult(env: DevicesEnv, p: Principal, resultId: string, org: () => OrgRpc, out: Reply, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
  if (!isPerson(p)) return out.error(403, "forbidden", "Only a person stops a device here; a session's agent uses DELETE /work/devices.", { reason: "people_only" });
  const key = env.LIM_API_KEY?.trim();
  if (!key) return unavailable(out);
  const notFound = () => out.error(404, "not_found", "No such device.");
  const row = await org().result(p, resultId);
  if (!row || row.type !== "device") return notFound();
  const id = row.ref;
  const meta = asObject(row.meta);
  const platform = (meta?.platform ?? PLATFORMS.find((pl) => id.startsWith(`${pl}_`))) as Platform | undefined;
  if (!platform || !PLATFORMS.includes(platform) || !INSTANCE_ID.test(id)) return notFound();
  const who = { org: p.org, sid: row.sessionId };
  try {
    const r = await removeDevice(limrun(key), who, platform, id);
    if (r === false) return notFound();
    if (r?.was) usage(env, who, "device.stopped", { platform, instance_id: id, by: "person", ...(r.build ? { build_id: r.build } : {}) }, waitUntil);
    if (meta?.state === "ready") await endResults(org(), who, [id]);
    return answerWork(out, "work.device.halt", { id, stopped: !!r?.was });
  } catch (e) {
    return out.error(502, "device_failed", e instanceof Error ? e.message : String(e), { retryable: true });
  }
}

/**
 * A thread done or deleted: stop its devices and mark their results ended, after the reply. Best
 * effort: never throws, and does nothing on a server without devices.
 */
export async function endSessionDevices(env: DevicesEnv, who: Who, org: () => OrgRpc, why: string): Promise<void> {
  const key = env.LIM_API_KEY?.trim();
  if (!key) return;
  try {
    const stopped = await removeAll(env, limrun(key), who, why);
    if (stopped.length) await endResults(org(), who, stopped);
  } catch (e) {
    console.log(JSON.stringify({ level: "warn", event: "device.end_failed", org_id: who.org, session_id: who.sid, why, error: e instanceof Error ? e.message : String(e) }));
  }
}
