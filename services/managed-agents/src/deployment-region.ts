import { following } from "./computer-moved.js";
import { DEPLOYMENT_REGIONS, type DeploymentRegion } from "./protocol.js";

/**
 * Deployment regions (work 057). Each is a Modal sandbox region, used as is,
 * and maps to the nearest Durable Object location hint. A hint is best
 * effort and applies only when an object is first created, so lookups by
 * name need no region.
 */
const LOCATION_HINTS: Record<DeploymentRegion, DurableObjectLocationHint> = {
  us: "enam",
  eu: "weur",
  ap: "apac",
  "us-east": "enam",
  "us-central": "enam",
  "us-south": "enam",
  "us-west": "wnam",
  "eu-west": "weur",
  "eu-north": "eeur",
  "eu-south": "weur",
  "ap-northeast": "apac",
  "ap-southeast": "apac",
  "ap-south": "apac",
  "ap-melbourne": "oc",
  jp: "apac",
  au: "oc",
  uk: "weur",
  ca: "enam",
  me: "me",
  sa: "sam",
  af: "afr",
  mx: "wnam",
};

/** Supported values, for error messages. */
export const SUPPORTED_REGIONS = DEPLOYMENT_REGIONS.join(", ");

/** Header carrying the location hint to the Workerd runtime's session create. */
export const LOCATION_HINT_HEADER = "x-opencomputer-location-hint";

/** The region, undefined when absent, or null when present and unsupported. */
export function parseDeploymentRegion(
  value: unknown,
): DeploymentRegion | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" && Object.hasOwn(LOCATION_HINTS, value)
    ? (value as DeploymentRegion)
    : null;
}

export function modalRegion(region: DeploymentRegion | undefined): string | undefined {
  return region;
}

export function durableObjectLocationHint(
  region: DeploymentRegion | undefined,
): DurableObjectLocationHint | undefined {
  return region ? LOCATION_HINTS[region] : undefined;
}

/** `getByName` options placing a new object in the deployment's region. */
export function regionPlacement(
  region: DeploymentRegion | undefined,
): DurableObjectNamespaceGetDurableObjectOptions | undefined {
  const locationHint = durableObjectLocationHint(region);
  return locationHint ? { locationHint } : undefined;
}

/** Headers asking the Workerd runtime to create a session object in the region. */
export function regionHeaders(region: DeploymentRegion | undefined): Record<string, string> {
  const locationHint = durableObjectLocationHint(region);
  return locationHint ? { [LOCATION_HINT_HEADER]: locationHint } : {};
}

/** A location hint read back from `LOCATION_HINT_HEADER`, when it is one. */
export function parseLocationHint(
  value: string | null,
): DurableObjectLocationHint | undefined {
  return Object.values(LOCATION_HINTS).find((hint) => hint === value);
}

/**
 * Where an organization's session objects are created (design 029, S4): beside
 * the hosts, which produce every session's stream, so each consumer (a viewer,
 * Slack, the log's readers) crosses its own distance once. The hosts' region
 * is the platform's `AZURE_COMPUTER_REGION` (platform/computers/resources.ts
 * creates every computer there); the edge is given the same value so it can
 * place an object before the organization has a computer.
 *
 * Only regions computers have run in are listed: an unknown one places
 * nothing, as before, and test/deployment-region.test.ts fails on a config
 * that names one. A hint counts at an object's first `get` only: this moves
 * no object that exists.
 */
const HOST_REGION_HINTS: Record<string, DurableObjectLocationHint> = {
  eastus: "enam",
  eastus2: "enam",
  centralus: "enam",
  westus2: "wnam",
  westus3: "wnam",
  westeurope: "weur",
  northeurope: "weur",
};

export interface HostRegionEnv {
  /** The Azure region computers are created in; unset where the operator runs the hosts (self-hosted): no hint. */
  AZURE_COMPUTER_REGION?: string;
  /** The Computer namespace, where the Worker binds it. */
  COMPUTERS?: unknown;
}

/** A Durable Object namespace as a Worker here binds it: all of it, or the methods it calls. */
interface ByName<S> {
  getByName(name: string, options?: DurableObjectNamespaceGetDurableObjectOptions): S;
}

/**
 * A stub by name, its object made beside the hosts if this is the first time anything reaches it.
 * The only way a stub of a Computer or a Live is made, in every Worker that binds one:
 * the hint counts once, at the first `get`, and an object made without it stays where it fell
 * (test/deployment-region.test.ts holds the rule).
 */
export function besideHosts<S>(namespace: ByName<S>, name: string, env: HostRegionEnv, exactly = false): S {
  const placement = hostPlacement(env);
  const at = (name: string) => (placement ? namespace.getByName(name, placement) : namespace.getByName(name));
  // A Computer may have moved under another name (computer-moved.ts): its stub follows it,
  // unless the caller is the move itself and means the object of exactly this name.
  return namespace === env.COMPUTERS && !exactly ? following(at, name) : at(name);
}

/** The ids objects of these names have, or would have: asks no object, so makes none. */
export function objectIds(names: string[], namespace: unknown): string[] {
  return names.map((name) => (namespace as { idFromName(name: string): { toString(): string } }).idFromName(name).toString());
}

/** `getByName` options placing a new object beside the hosts. */
export function hostPlacement(
  env: HostRegionEnv,
): DurableObjectNamespaceGetDurableObjectOptions | undefined {
  const region = env.AZURE_COMPUTER_REGION;
  const locationHint = region && Object.hasOwn(HOST_REGION_HINTS, region) ? HOST_REGION_HINTS[region] : undefined;
  return locationHint ? { locationHint } : undefined;
}

/** The city this isolate runs in, once known. An isolate does not move. */
let here: string | undefined;

/** The city (Cloudflare's code, `IAD`) an object of ours runs in; null where the operator runs the hosts, or when it cannot be learned. */
export async function cityHere(env: HostRegionEnv): Promise<string | null> {
  if (!hostPlacement(env)) return null;
  if (here) return here;
  try {
    const trace = await fetch("https://www.cloudflare.com/cdn-cgi/trace", { signal: AbortSignal.timeout(2_000) });
    here = /^colo=([A-Z]{3})$/m.exec(await trace.text())?.[1];
  } catch {
    // Not known this time.
  }
  return here ?? null;
}

/** The same for an object made under a unique id: the hint counts when the id is first reached. */
export function besideHostsById<S>(
  namespace: { idFromString(id: string): DurableObjectId; get(id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions): S },
  id: string,
  env: HostRegionEnv,
): S {
  const placement = hostPlacement(env);
  const of = namespace.idFromString(id);
  return placement ? namespace.get(of, placement) : namespace.get(of);
}

/** An object just named by a unique id. `city` is the first call that reaches it, so the call that makes it. */
export interface Candidate {
  id: string;
  city(): Promise<string | null>;
}

/** Of 8 objects made from one place, one was in the wanted city 96 times of 96; of 4, 92 (design 029, S6). */
const CANDIDATES = 8;
/** All 8 answer in 0.1 s (p95). An answer that hangs is not waited for longer than this. */
const PICK_MS = 2_000;

/**
 * An object made in a wanted city (design 029, S6). A hint names a region, so a few are made side by side and the first
 * that answers from `wanted` is kept, without waiting for the rest. None there: the one that answered first, and its
 * city says so. `wanted` null, as where the operator runs the hosts: one is named, and none is reached. The rest are
 * never reached again, so the class must store nothing before its first real call. Who asks keeps the id: nothing else
 * leads to the object. Throws when none answered.
 */
export async function madeIn(wanted: string | null, make: () => Candidate): Promise<{ id: string; city: string | null; made: number }> {
  if (wanted === null) return { id: make().id, city: null, made: 1 };
  let first: { id: string; city: string | null } | undefined;
  const asked = Array.from({ length: CANDIDATES }, async () => {
    const candidate = make();
    const answered = { id: candidate.id, city: await candidate.city() };
    first ??= answered;
    if (answered.city !== wanted) throw new Error(`made in ${answered.city}`);
    return answered;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), PICK_MS)));
  const there = await Promise.race([Promise.any(asked).catch(() => undefined), late]);
  clearTimeout(timer);
  const kept = there ?? first;
  if (!kept) throw new Error("no object answered");
  return { ...kept, made: CANDIDATES };
}
