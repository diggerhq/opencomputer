// The platform builds and publishes the CI overflow runner images itself (work 168 PR 5): no one
// runs a build by hand. The Worker carries the runner's files (computer/offload/ci-runner, embedded
// at build time in runner-files.generated.ts); a reconcile pass, on the cron tick and on the
// operator route POST /internal/ci-overflow/images, zips them, uploads the zip to S3 and creates or
// updates the `<prefix>-<tier>` MicroVM image in every region, then polls the build on later passes
// and stores each (region, tier)'s version in D1 (ci_runner_images). The launcher runs the stored
// version; CI_OVERFLOW_IMAGE_VERSION still overrides it.
// selfhost/aws/build-ci-runner-image.sh is the manual fallback and sends the same requests.
//
// Invariants:
// - Nothing is built when the files are unchanged: a row whose hash is the files' content hash and
//   whose build is SUCCESSFUL (or still building, which is only polled) costs one D1 read, no AWS
//   call. A FAILED build of the same hash is not retried on its own; the operator route's ?force=1
//   retries it.
// - The running version stays in service while a new one builds: `active_version` changes only
//   when a build is SUCCESSFUL.
// - The same content asks AWS for the same thing: the zip key is the content hash, a version whose
//   code is that zip is reused, and the clientToken is derived from what is built (as the script).
// - Credentials come from the environment (Infisical); nothing names an account or logs a secret.

import { AwsV4Signer } from "aws4fetch";

import { ciOverflowConfig, TIERS, type CiOverflowEnv, type ImageTier } from "./launcher.js";
import { lambdaMicrovmsCall, MicrovmApiError, type AwsCredentials, type Fetch } from "./microvms.js";
import { contentHash, sha256Hex, storedZip, type ZipFile } from "./zip.js";

export interface CiImageBuilderEnv extends CiOverflowEnv {
  CI_IMAGE_BUILDER_AWS_ACCESS_KEY_ID?: string;
  CI_IMAGE_BUILDER_AWS_SECRET_ACCESS_KEY?: string;
  CI_IMAGE_BUILDER_AWS_SESSION_TOKEN?: string;
  /** The role Lambda MicroVMs assumes to read the zip. */
  CI_IMAGE_BUILD_ROLE_ARN?: string;
  /** The build zip's bucket, one per region: "{region}" is replaced with each region. */
  CI_IMAGE_BUCKET?: string;
  /** The Lambda-managed base image; default: the only one listed in the region. */
  CI_IMAGE_BASE_ARN?: string;
}

export interface CiImageBuilderConfig {
  accountId: string;
  partition: string;
  regions: string[];
  imagePrefix: string;
  credentials: AwsCredentials;
  buildRoleArn: string;
  bucket: string;
  baseImageArn?: string;
}

/** The builder's configuration, or null when this environment does not build the images. */
export function ciImageBuilderConfig(env: CiImageBuilderEnv): CiImageBuilderConfig | null {
  const accountId = env.CI_OVERFLOW_AWS_ACCOUNT_ID?.trim();
  const accessKeyId = env.CI_IMAGE_BUILDER_AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.CI_IMAGE_BUILDER_AWS_SECRET_ACCESS_KEY?.trim();
  const buildRoleArn = env.CI_IMAGE_BUILD_ROLE_ARN?.trim();
  const bucket = env.CI_IMAGE_BUCKET?.trim();
  if (!accountId || !/^\d{12}$/.test(accountId) || !accessKeyId || !secretAccessKey || !buildRoleArn || !bucket) return null;
  const role = /^arn:(aws[a-z-]*):iam::(\d{12}):role\/[A-Za-z0-9+=,.@_/-]+$/.exec(buildRoleArn);
  if (!role || !/^[a-z0-9{}][a-z0-9.{}-]{1,70}[a-z0-9{}]$/.test(bucket)) return null;
  const baseImageArn = env.CI_IMAGE_BASE_ARN?.trim() || undefined;
  if (baseImageArn && !/^arn:aws[a-z-]*:[A-Za-z0-9:/._-]+$/.test(baseImageArn)) return null;
  // The launcher's regions and prefix: what is built is what runs.
  const overflow = ciOverflowConfig({ ...env, CI_OVERFLOW_AWS_ACCESS_KEY_ID: accessKeyId, CI_OVERFLOW_AWS_SECRET_ACCESS_KEY: secretAccessKey });
  if (!overflow) return null;
  return {
    accountId,
    partition: role[1]!,
    regions: overflow.regions,
    imagePrefix: overflow.imagePrefix,
    credentials: { accessKeyId, secretAccessKey, sessionToken: env.CI_IMAGE_BUILDER_AWS_SESSION_TOKEN?.trim() || undefined },
    buildRoleArn,
    bucket,
    ...(baseImageArn ? { baseImageArn } : {}),
  };
}

export type ImageBuildState = "PENDING" | "IN_PROGRESS" | "SUCCESSFUL" | "FAILED" | string;

/** One (region, tier): the newest build asked for, and the version in service. */
export interface CiImageRow {
  region: string;
  tier: ImageTier;
  hash: string;
  imageArn: string;
  imageVersion: string;
  state: ImageBuildState;
  reason: string | null;
  /** The last SUCCESSFUL version, the one the launcher runs. */
  activeVersion: string | null;
  activeHash: string | null;
  updatedAtMs: number;
}

export interface CiImageStore {
  list(): Promise<CiImageRow[]>;
  get(region: string, tier: ImageTier): Promise<CiImageRow | null>;
  put(row: CiImageRow): Promise<void>;
}

interface D1Row {
  region: string;
  tier: string;
  hash: string;
  image_arn: string;
  image_version: string;
  state: string;
  reason: string | null;
  active_version: string | null;
  active_hash: string | null;
  updated_at_ms: number;
}

function fromD1(r: D1Row): CiImageRow {
  return {
    region: r.region,
    tier: r.tier as ImageTier,
    hash: r.hash,
    imageArn: r.image_arn,
    imageVersion: r.image_version,
    state: r.state,
    reason: r.reason,
    activeVersion: r.active_version,
    activeHash: r.active_hash,
    updatedAtMs: Number(r.updated_at_ms),
  };
}

/** ci_runner_images (migration 0012). */
export function d1CiImageStore(db: D1Database): CiImageStore {
  return {
    async list() {
      const { results } = await db.prepare("SELECT * FROM ci_runner_images ORDER BY region, tier").all<D1Row>();
      return results.map(fromD1);
    },
    async get(region, tier) {
      const row = await db.prepare("SELECT * FROM ci_runner_images WHERE region = ? AND tier = ?").bind(region, tier).first<D1Row>();
      return row ? fromD1(row) : null;
    },
    async put(r) {
      await db
        .prepare(
          `INSERT INTO ci_runner_images (region, tier, hash, image_arn, image_version, state, reason, active_version, active_hash, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (region, tier) DO UPDATE SET hash = excluded.hash, image_arn = excluded.image_arn,
             image_version = excluded.image_version, state = excluded.state, reason = excluded.reason,
             active_version = excluded.active_version, active_hash = excluded.active_hash, updated_at_ms = excluded.updated_at_ms`,
        )
        .bind(r.region, r.tier, r.hash, r.imageArn, r.imageVersion, r.state, r.reason, r.activeVersion, r.activeHash, r.updatedAtMs)
        .run();
    },
  };
}

/** The version the launcher runs for (region, tier): the override, else the stored SUCCESSFUL one, else none (AWS's latest). */
export async function selectImageVersion(
  override: string | undefined,
  store: Pick<CiImageStore, "get"> | null,
  region: string,
  tier: ImageTier,
  imageArn: string,
): Promise<string | undefined> {
  if (override) return override;
  if (!store) return undefined;
  const row = await store.get(region, tier);
  // A row for another image (the prefix or account changed) names a version of that image, not this one.
  if (!row?.activeVersion || row.imageArn !== imageArn) return undefined;
  return row.activeVersion;
}

export function imageName(config: Pick<CiImageBuilderConfig, "imagePrefix">, tier: ImageTier): string {
  return `${config.imagePrefix}-${tier}`;
}

export function imageIdent(config: Pick<CiImageBuilderConfig, "partition" | "accountId" | "imagePrefix">, region: string, tier: ImageTier): string {
  return `arn:${config.partition}:lambda:${region}:${config.accountId}:microvm-image:${imageName(config, tier)}`;
}

export function bucketFor(config: Pick<CiImageBuilderConfig, "bucket">, region: string): string {
  return config.bucket.replaceAll("{region}", region);
}

export function zipKey(hash: string): string {
  return `ci-runner/${hash}.zip`;
}

export function zipUri(config: Pick<CiImageBuilderConfig, "bucket">, region: string, hash: string): string {
  return `s3://${bucketFor(config, region)}/${zipKey(hash)}`;
}

/** Virtual-hosted S3 URL; path style for a bucket with dots (its TLS name would not match). */
export function s3ObjectUrl(bucket: string, region: string, key: string): string {
  return bucket.includes(".") ? `https://s3.${region}.amazonaws.com/${bucket}/${key}` : `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
}

/** The Create/Update request fields both share, as build-ci-runner-image.sh sends them. */
export async function imageInput(
  config: Pick<CiImageBuilderConfig, "buildRoleArn">,
  tier: ImageTier,
  hash: string,
  base: { arn: string; version: string },
  uri: string,
  attempt = "",
): Promise<Record<string, unknown>> {
  const mib = TIERS[tier].memoryMiB;
  const digest = (await sha256Hex(`${config.buildRoleArn}|${base.arn}|${base.version}|${uri}${attempt ? `|${attempt}` : ""}`)).slice(0, 12);
  return {
    baseImageArn: base.arn,
    baseImageVersion: base.version,
    buildRoleArn: config.buildRoleArn,
    description: `OpenComputer CI overflow runner, tier ${tier} (${mib} MiB), ${hash}`,
    codeArtifact: { uri },
    cpuConfigurations: [{ architecture: "X86_64" }],
    resources: [{ minimumMemoryInMiB: mib }],
    // Docker in the MicroVM needs the extra OS capabilities; the runner needs no hooks.
    additionalOsCapabilities: ["ALL"],
    clientToken: `oc-ci-${tier}-${hash}-${digest}`.slice(0, 64),
  };
}

export function createImageBody(name: string, input: Record<string, unknown>, hash: string): Record<string, unknown> {
  return { name, ...input, tags: { "opencomputer:ci-overflow": hash } };
}

/** `sort -V`, enough for AWS's version strings ("1", "2", "10", "1.2.3"). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/(\d+)/);
  const pb = b.split(/(\d+)/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "";
    const y = pb[i] ?? "";
    if (x === y) continue;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) return Number(x) - Number(y) || x.length - y.length;
    return x < y ? -1 : 1;
  }
  return 0;
}

interface Page<T> {
  items?: T[];
  nextToken?: string;
}

interface ManagedVersion {
  imageVersion?: string;
  status?: string;
  supportedCpuConfigurations?: { architecture?: string }[];
}

interface ImageVersion {
  imageVersion?: string;
  state?: string;
  stateReason?: string;
  codeArtifact?: { uri?: string };
}

export interface ReconcileDeps {
  config: CiImageBuilderConfig;
  store: CiImageStore;
  files: readonly ZipFile[];
  fetcher?: Fetch;
  now?: () => number;
  log?: (level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>) => void;
}

export interface ReconcileResult {
  hash: string;
  images: { region: string; tier: ImageTier; action: "unchanged" | "building" | "built" | "started" | "reused" | "failed" | "error"; version?: string; reason?: string }[];
}

/**
 * One pass: for every region and tier, build when the files changed, poll a build in progress, and
 * record what AWS answered. Never throws for one image's error: it is recorded and the rest go on.
 */
export async function reconcileCiImages(deps: ReconcileDeps, options: { force?: boolean } = {}): Promise<ReconcileResult> {
  const { config, store } = deps;
  const fetcher: Fetch = deps.fetcher ?? ((r) => fetch(r));
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => {});
  const call = <T>(region: string, method: string, path: string, body?: unknown) =>
    lambdaMicrovmsCall<T>(config.credentials, fetcher, region, method, path, body);
  const hash = await contentHash(deps.files);
  const tiers = Object.keys(TIERS) as ImageTier[];
  const result: ReconcileResult = { hash, images: [] };
  let zip: Uint8Array | undefined;

  for (const region of config.regions) {
    // Resolved once per region, and only when something there is built.
    let prepared: { uri: string; base: { arn: string; version: string } } | undefined;
    for (const tier of tiers) {
      const ident = imageIdent(config, region, tier);
      const row = await store.get(region, tier);
      const current = row && row.imageArn === ident && row.hash === hash ? row : null;
      try {
        if (current?.state === "SUCCESSFUL" || (current?.state === "FAILED" && !options.force)) {
          result.images.push({ region, tier, action: current.state === "FAILED" ? "failed" : "unchanged", version: current.imageVersion, ...(current.reason ? { reason: current.reason } : {}) });
          continue;
        }
        if (current && (current.state === "PENDING" || current.state === "IN_PROGRESS")) {
          const polled = await pollVersion(call, region, current, now());
          await store.put(polled);
          result.images.push({ region, tier, action: polled.state === "SUCCESSFUL" ? "built" : polled.state === "FAILED" ? "failed" : "building", version: polled.imageVersion, ...(polled.reason ? { reason: polled.reason } : {}) });
          if (polled.state === "SUCCESSFUL") log("info", "ci_image.built", { region, tier, hash, version: polled.imageVersion });
          if (polled.state === "FAILED") log("error", "ci_image.failed", { region, tier, hash, version: polled.imageVersion, reason: polled.reason });
          continue;
        }

        if (!prepared) {
          zip ??= storedZip(deps.files);
          const uri = zipUri(config, region, hash);
          await uploadZip(config, fetcher, region, hash, zip);
          prepared = { uri, base: await baseImage(call, region, config.baseImageArn) };
        }
        const attempt = current?.state === "FAILED" ? String(now()) : "";
        const input = await imageInput(config, tier, hash, prepared.base, prepared.uri, attempt);
        const started = await startBuild(call, region, ident, imageName(config, tier), hash, prepared.uri, input, attempt !== "");
        const next: CiImageRow = {
          region,
          tier,
          hash,
          imageArn: started.imageArn ?? ident,
          imageVersion: started.imageVersion,
          state: started.state ?? "PENDING",
          reason: null,
          activeVersion: row?.imageArn === ident ? row.activeVersion : null,
          activeHash: row?.imageArn === ident ? row.activeHash : null,
          updatedAtMs: now(),
        };
        if (next.state === "SUCCESSFUL") {
          next.activeVersion = next.imageVersion;
          next.activeHash = hash;
        }
        // The canonical ident is stored so the next pass matches it, whatever ARN form AWS answers.
        next.imageArn = ident;
        await store.put(next);
        result.images.push({ region, tier, action: started.reused ? "reused" : "started", version: next.imageVersion });
        log("info", "ci_image.build_started", { region, tier, hash, version: next.imageVersion, reused: started.reused });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        result.images.push({ region, tier, action: "error", reason });
        log("error", "ci_image.reconcile_failed", { region, tier, hash, error: reason });
      }
    }
  }
  return result;
}

type Call = <T>(region: string, method: string, path: string, body?: unknown) => Promise<T>;

const enc = encodeURIComponent;

async function pollVersion(call: Call, region: string, row: CiImageRow, nowMs: number): Promise<CiImageRow> {
  const v = await call<ImageVersion>(region, "GET", `/microvm-images/${enc(row.imageArn)}/versions/${enc(row.imageVersion)}`);
  const state = v.state ?? row.state;
  const next: CiImageRow = { ...row, state, reason: state === "FAILED" ? (v.stateReason ?? "the build failed") : null, updatedAtMs: nowMs };
  if (state === "SUCCESSFUL") {
    next.activeVersion = row.imageVersion;
    next.activeHash = row.hash;
  }
  return next;
}

/** PUT the zip to S3 (the same key for the same files; a repeat PUT is harmless). */
export async function uploadZip(
  config: Pick<CiImageBuilderConfig, "bucket" | "credentials">,
  fetcher: Fetch,
  region: string,
  hash: string,
  zip: Uint8Array,
): Promise<void> {
  const signer = new AwsV4Signer({
    method: "PUT",
    url: s3ObjectUrl(bucketFor(config, region), region, zipKey(hash)),
    headers: { "content-type": "application/zip" },
    body: zip,
    service: "s3",
    region,
    accessKeyId: config.credentials.accessKeyId,
    secretAccessKey: config.credentials.secretAccessKey,
    sessionToken: config.credentials.sessionToken,
  });
  const signed = await signer.sign();
  const response = await fetcher(new Request(signed.url, { method: "PUT", headers: signed.headers, body: zip }));
  if (!response.ok) {
    const text = await response.text();
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? `HTTP${response.status}`;
    throw new Error(`S3 refused the build zip (${code}, ${response.status})`);
  }
}

async function listAll<T>(call: Call, region: string, path: string): Promise<T[]> {
  const out: T[] = [];
  let token: string | undefined;
  for (let page = 0; page < 50; page++) {
    const r = await call<Page<T>>(region, "GET", `${path}?maxResults=50${token ? `&nextToken=${enc(token)}` : ""}`);
    out.push(...(r.items ?? []));
    token = r.nextToken;
    if (!token) break;
  }
  return out;
}

/** The base image (configured, or the only managed one) and its newest AVAILABLE X86_64 version. */
export async function baseImage(call: Call, region: string, configured?: string): Promise<{ arn: string; version: string }> {
  let arn = configured;
  if (!arn) {
    const images = (await listAll<{ imageArn?: string }>(call, region, "/managed-microvm-images")).map((i) => i.imageArn).filter((a): a is string => !!a);
    if (images.length !== 1) throw new Error(`${region}: found ${images.length} managed base images; set CI_IMAGE_BASE_ARN`);
    arn = images[0]!;
  }
  const versions = (await listAll<ManagedVersion>(call, region, `/managed-microvm-images/${enc(arn)}/versions`))
    .filter((v) => v.status === "AVAILABLE" && v.supportedCpuConfigurations?.some((c) => c.architecture === "X86_64") && v.imageVersion)
    .map((v) => v.imageVersion!)
    .sort(compareVersions);
  const version = versions.at(-1);
  if (!version) throw new Error(`${region}: no AVAILABLE X86_64 base image version`);
  return { arn, version };
}

/** Create the image, or reuse a version built from the same zip, or add a version. */
async function startBuild(
  call: Call,
  region: string,
  ident: string,
  name: string,
  hash: string,
  uri: string,
  input: Record<string, unknown>,
  retry: boolean,
): Promise<{ imageArn?: string; imageVersion: string; state?: string; reused: boolean }> {
  let exists = true;
  try {
    await call(region, "GET", `/microvm-images/${enc(ident)}`);
  } catch (error) {
    if (!(error instanceof MicrovmApiError && (error.type === "ResourceNotFoundException" || error.status === 404))) throw error;
    exists = false;
  }
  if (!exists) {
    const r = await call<{ imageArn?: string; imageVersion?: string }>(region, "POST", "/microvm-images", createImageBody(name, input, hash));
    if (!r.imageVersion) throw new Error("CreateMicrovmImage answered without a version");
    return { imageArn: r.imageArn, imageVersion: r.imageVersion, reused: false };
  }
  if (!retry) {
    const have = (await listAll<ImageVersion>(call, region, `/microvm-images/${enc(ident)}/versions`)).find((v) => v.codeArtifact?.uri === uri && v.state !== "FAILED" && v.imageVersion);
    if (have) return { imageArn: ident, imageVersion: have.imageVersion!, state: have.state, reused: true };
  }
  const r = await call<{ imageArn?: string; imageVersion?: string }>(region, "PUT", `/microvm-images/${enc(ident)}`, input);
  if (!r.imageVersion) throw new Error("UpdateMicrovmImage answered without a version");
  return { imageArn: r.imageArn, imageVersion: r.imageVersion, reused: false };
}
