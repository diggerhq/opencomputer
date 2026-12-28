// CI overflow on cloud runners (work 168 PR 5): when the organization's computer has no free CI
// slot, the router hands the job here. One job, one overflow runner, one just-in-time runner.
//
// launch: billing admission (credits and the monthly cap, api-edge) -> run in the first region that
// takes it (quota, capacity and throttling fail over to the next) -> the JIT runner is minted while
// the overflow runner boots -> once it is RUNNING, the JIT config goes to the image's agent on port
// 8080 through an auth token. Any failure after the run terminates the overflow runner and deletes
// the JIT runner, so a refused or broken launch leaves nothing behind.
//
// finish: terminate (idempotent), then post the overflow runner's minutes to api-edge, which meters
// them. A `free` job (its computer was preparing its first golden) skips admission and is never
// metered: its minutes are only logged (`ci_overflow_warmup_free`), our cost.
//
// Invariants:
// - The JIT config is a credential: it goes only into the agent's request body, never into a log,
//   an error message or the ref.
// - clientToken is the runner: a retried launch of the same runner is the same overflow runner.
// - AWS bounds every overflow runner: maximumDurationInSeconds is the job's timeout plus grace, at most
//   8 h. The idle policy never suspends a running job (idle counts only inbound traffic, and a job
//   has none) but ends a suspended one quickly.
// - Credentials, account and regions come from the environment; nothing names an account.

import { overflowReserveUsd } from "../actors/ci-queue/contract.js";
import type { CiSize, OverflowFinish, OverflowJob, OverflowLaunch, OverflowLauncher } from "./contract.js";
import { failsOver, imageArnFor, type RunnerInstance, type RunnerClient, type RunRunnerInput } from "./provider.js";
import type { CiOverflowUsage } from "./usage.js";

export const AGENT_PORT = 8080;
export const MAX_DURATION_SECONDS = 8 * 60 * 60;
export const DEFAULT_TIMEOUT_MINUTES = 360;
export const GRACE_SECONDS = 5 * 60;
export const BOOT_TIMEOUT_MS = 120_000;
export const TOKEN_MINUTES = 15;

/**
 * Overflow runner sizing: an image sets only its baseline memory (`minimumMemoryInMiB`, at most 8 GB);
 * the baseline vCPU follows at 1 per 2 GB, and a running overflow runner bursts to 4x both (at most
 * 32 GB / 16 vCPU). The baseline is guaranteed and billed while running; use above it is billed per
 * second. Burst memory is not guaranteed (a 2 GB-baseline build died near its 8 GB peak in the
 * work 119 spike), so a size's memory must come from the baseline wherever the baseline can hold it.
 *
 * Every size runs on the one 8 GB / 4 vCPU baseline tier:
 * - 2x8 (ubuntu-latest: 2 vCPU, 7-8 GB): 8 GB and 4 vCPU guaranteed.
 * - 4x16: 4 vCPU guaranteed, 8 GB guaranteed + burst to 16 GB.
 * - 8x32: 4 vCPU / 8 GB guaranteed, burst to 8 vCPU / 32 GB (the peak is 16 vCPU / 32 GB).
 *
 * The overflow runner could burst past the label (to 16 vCPU / 32 GB); the image's agent confines the job to
 * it (computer/offload/ci-runner: a cgroup with cpuset/cpu.max and memory.max from the size the
 * launcher delivers, holding the runner, dockerd and every container), so a job uses at most its
 * label's size. The customer is billed by the label (api-edge ci_usage.ts); AWS still bills us the
 * overflow runner's actual use, which is now bounded by the label (and never below the 8 GB / 4 vCPU baseline).
 */
export const BASELINE_MIB_PER_VCPU = 2048;
export const BURST_FACTOR = 4;
export const MAX_BASELINE_MIB = 8192;
export type ImageTier = "8g";
export const TIERS: Record<ImageTier, { memoryMiB: number }> = { "8g": { memoryMiB: 8192 } };
export const SIZE_IMAGES: Record<CiSize, { tier: ImageTier; vcpu: number; memoryMiB: number }> = {
  "2x8": { tier: "8g", vcpu: 2, memoryMiB: 8192 },
  "4x16": { tier: "8g", vcpu: 4, memoryMiB: 16384 },
  "8x32": { tier: "8g", vcpu: 8, memoryMiB: 32768 },
};

/** What a tier guarantees (its baseline) and what it can burst to (4x, capped at AWS's 16 vCPU / 32 GB). */
export function tierResources(tier: ImageTier): { baseline: { vcpu: number; memoryMiB: number }; peak: { vcpu: number; memoryMiB: number } } {
  const mib = TIERS[tier].memoryMiB;
  const vcpu = mib / BASELINE_MIB_PER_VCPU;
  return { baseline: { vcpu, memoryMiB: mib }, peak: { vcpu: Math.min(16, vcpu * BURST_FACTOR), memoryMiB: Math.min(32768, mib * BURST_FACTOR) } };
}

export interface CiOverflowConfig {
  accountId: string;
  /** In failover order; the first is home (us-east-1, nearest the eastus computers). */
  regions: string[];
  /** Image names are `<prefix>-<tier>` in every region. */
  imagePrefix: string;
  imageVersion?: string;
  partition?: string;
}

export interface CiOverflowEnv {
  CI_OVERFLOW_AWS_ACCOUNT_ID?: string;
  CI_OVERFLOW_AWS_ACCESS_KEY_ID?: string;
  CI_OVERFLOW_AWS_SECRET_ACCESS_KEY?: string;
  CI_OVERFLOW_AWS_SESSION_TOKEN?: string;
  /** Comma-separated, in failover order. Default us-east-1. */
  CI_OVERFLOW_REGIONS?: string;
  CI_OVERFLOW_IMAGE_PREFIX?: string;
  CI_OVERFLOW_IMAGE_VERSION?: string;
}

/** The configuration, or null when overflow is not set up in this environment. */
export function ciOverflowConfig(env: CiOverflowEnv): (CiOverflowConfig & { credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } }) | null {
  const accountId = env.CI_OVERFLOW_AWS_ACCOUNT_ID?.trim();
  const accessKeyId = env.CI_OVERFLOW_AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.CI_OVERFLOW_AWS_SECRET_ACCESS_KEY?.trim();
  if (!accountId || !/^\d{12}$/.test(accountId) || !accessKeyId || !secretAccessKey) return null;
  const regions = (env.CI_OVERFLOW_REGIONS || "us-east-1")
    .split(",")
    .map((r) => r.trim())
    .filter((r) => /^[a-z]{2}(-[a-z]+)+-\d+$/.test(r));
  if (regions.length === 0) return null;
  return {
    accountId,
    regions,
    imagePrefix: env.CI_OVERFLOW_IMAGE_PREFIX?.trim() || "oc-ci-runner",
    imageVersion: env.CI_OVERFLOW_IMAGE_VERSION?.trim() || undefined,
    credentials: { accessKeyId, secretAccessKey, sessionToken: env.CI_OVERFLOW_AWS_SESSION_TOKEN?.trim() || undefined },
  };
}

export function imageArn(config: CiOverflowConfig, region: string, size: CiSize): string {
  return imageArnFor(config.partition ?? "aws", region, config.accountId, `${config.imagePrefix}-${SIZE_IMAGES[size].tier}`);
}

/** The job's timeout (GitHub's 6 h default when unknown) plus grace, at most AWS's 8 h. */
export function maxDurationSeconds(timeoutMinutes: number | undefined): number {
  const minutes = timeoutMinutes && timeoutMinutes > 0 ? timeoutMinutes : DEFAULT_TIMEOUT_MINUTES;
  return Math.min(MAX_DURATION_SECONDS, Math.ceil(minutes * 60) + GRACE_SECONDS);
}

/**
 * `imageVersion`: the version to run (images.ts selectImageVersion: CI_OVERFLOW_IMAGE_VERSION, else
 * the platform's last SUCCESSFUL build); none runs the image's latest.
 */
export function runInput(config: CiOverflowConfig, region: string, job: OverflowJob, imageVersion = config.imageVersion): RunRunnerInput {
  const maximumDurationInSeconds = maxDurationSeconds(job.timeoutMinutes);
  return {
    imageIdentifier: imageArn(config, region, job.size),
    ...(imageVersion ? { imageVersion } : {}),
    clientToken: clientToken(job),
    maximumDurationInSeconds,
    idlePolicy: { maxIdleDurationSeconds: maximumDurationInSeconds, suspendedDurationSeconds: 60, autoResumeEnabled: false },
    // The runner's own log (with the job's output) stays in GitHub; the overflow runner's console is not kept.
    logging: { disabled: {} },
  };
}

/** The runner: a retried launch of the same runner is the same overflow runner. Its name (unique) leads, so the cut is the account's. */
export function clientToken(job: OverflowJob): string {
  return `${job.name}-${job.accountId}`.slice(0, 64);
}

/**
 * The cap admission checks this launch against: the organization's cap less what its unmetered
 * overflow jobs may cost and this job's own reservation. Billing refuses at or below zero.
 */
export function admissionCapUsd(job: OverflowJob): number {
  const left = job.capUsd - (job.reservedUsd ?? 0) - overflowReserveUsd(job.size, 0);
  return Math.round(left * 1e6) / 1e6;
}

/** Billing's refusal as the job's failure: words for the check run, and the dashboard's code. */
export function refusal(reason: string | null): { outcome: "refused" | "unavailable"; reason: string; code: string } {
  switch (reason) {
    case "insufficient_credits":
      return { outcome: "refused", reason: "overflow was refused: your prepaid credits are empty", code: "credits_empty" };
    case "cap_reached":
      return { outcome: "refused", reason: "overflow was refused: this month's overflow cap is reached", code: "cap_reached" };
    case "halted":
      return { outcome: "refused", reason: "overflow was refused: billing has paused the organization", code: "billing_halted" };
    case "billing_unavailable":
      return { outcome: "unavailable", reason: "overflow is unavailable: billing could not be asked", code: "overflow_unavailable" };
    default:
      return { outcome: "refused", reason: `overflow was refused (${reason ?? "not allowed"})`, code: "overflow_refused" };
  }
}

/** `region/instanceId/launchedAtMs`. */
export function overflowRef(region: string, instanceId: string, launchedAtMs: number): string {
  return `${region}/${instanceId}/${launchedAtMs}`;
}

export function parseRef(ref: string): { region: string; instanceId: string; launchedAtMs: number } | null {
  const [region, instanceId, launched] = ref.split("/");
  const launchedAtMs = Number(launched);
  if (!region || !instanceId || !Number.isFinite(launchedAtMs)) return null;
  return { region, instanceId, launchedAtMs };
}

export interface CiOverflowAdmission {
  allowed: boolean;
  /** Why not: "insufficient_credits" | "cap_reached" | "billing_unavailable" ... */
  reason: string | null;
  spentUsd?: number;
}

export interface JitRunner {
  runnerId: number;
  encodedJitConfig: string;
}

export interface CloudRunnerOverflowDeps {
  config: CiOverflowConfig;
  cloud: RunnerClient;
  admission(accountId: string, capUsd: number): Promise<CiOverflowAdmission>;
  /** A repository- or organization-level JIT runner for the job, with its labels. */
  jitRunner(job: OverflowJob, name: string): Promise<JitRunner>;
  removeRunner(job: OverflowJob, runnerId: number): Promise<void>;
  usage(usage: CiOverflowUsage): Promise<void>;
  /**
   * The image version to run in a region (the platform's stored build); unset or undefined runs the
   * image's latest. CI_OVERFLOW_IMAGE_VERSION (config.imageVersion) wins over it.
   */
  imageVersion?(region: string, tier: ImageTier, imageArn: string): Promise<string | undefined>;
  /** The overflow runner agent's HTTP: `fetch` in production. */
  agentFetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  bootTimeoutMs?: number;
  log?: (level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>) => void;
}

export class CloudRunnerOverflow implements OverflowLauncher {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: NonNullable<CloudRunnerOverflowDeps["log"]>;

  constructor(private readonly d: CloudRunnerOverflowDeps) {
    this.now = d.now ?? (() => Date.now());
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = d.log ?? (() => {});
  }

  async launch(job: OverflowJob): Promise<OverflowLaunch> {
    if (!job.free) {
      let admission: CiOverflowAdmission;
      try {
        admission = await this.d.admission(job.accountId, admissionCapUsd(job));
      } catch (error) {
        return { outcome: "unavailable", reason: `billing admission failed: ${message(error)}`, code: "overflow_unavailable" };
      }
      if (!admission.allowed) return refusal(admission.reason);
    }

    const placed = await this.place(job);
    if ("reason" in placed) return { outcome: "unavailable", reason: placed.reason, code: "overflow_unavailable" };
    const { region, vm, launchedAtMs } = placed;
    let runner: JitRunner | undefined;
    try {
      // Minted while the overflow runner boots.
      const runnerName = job.name;
      const [minted, ready] = await Promise.allSettled([
        this.d.jitRunner(job, runnerName),
        this.ready(region, vm),
      ]);
      if (minted.status === "fulfilled") runner = minted.value;
      if (minted.status === "rejected") throw minted.reason;
      if (ready.status === "rejected") throw ready.reason;
      await this.deliver(region, ready.value, minted.value.encodedJitConfig, job);
      this.log("info", "ci_overflow_launched", { accountId: job.accountId, jobId: job.jobId, region, instanceId: vm.id, bootMs: this.now() - launchedAtMs, ...(job.free ? { free: true } : {}) });
      return { outcome: "launched", ref: overflowRef(region, vm.id, launchedAtMs), runnerId: minted.value.runnerId, runnerName };
    } catch (error) {
      this.log("warn", "ci_overflow_start_failed", { accountId: job.accountId, jobId: job.jobId, region, instanceId: vm.id, error: message(error) });
      await this.d.cloud.terminate(region, vm.id).catch(() => {});
      if (runner) await this.d.removeRunner(job, runner.runnerId).catch(() => {});
      return { outcome: "unavailable", reason: `the overflow runner did not start: ${message(error)}`, code: "overflow_unavailable" };
    }
  }

  /** Runs it in the first region that takes it. */
  private async place(job: OverflowJob): Promise<{ region: string; vm: RunnerInstance; launchedAtMs: number } | { reason: string }> {
    const errors: string[] = [];
    for (const region of this.d.config.regions) {
      try {
        const version = await this.version(region, job);
        const launchedAtMs = this.now();
        const vm = await this.d.cloud.run(region, runInput(this.d.config, region, job, version));
        return { region, vm, launchedAtMs };
      } catch (error) {
        errors.push(`${region}: ${message(error)}`);
        this.log("warn", "ci_overflow_region_refused", { accountId: job.accountId, jobId: job.jobId, region, error: message(error), failover: failsOver(error) });
        if (!failsOver(error)) break;
      }
    }
    return { reason: `no region took the overflow runner (${errors.join("; ")})` };
  }

  /** The override, else the stored build; a store that cannot answer runs the latest rather than nothing. */
  private async version(region: string, job: OverflowJob): Promise<string | undefined> {
    if (this.d.config.imageVersion) return this.d.config.imageVersion;
    if (!this.d.imageVersion) return undefined;
    try {
      return await this.d.imageVersion(region, SIZE_IMAGES[job.size].tier, imageArn(this.d.config, region, job.size));
    } catch (error) {
      this.log("warn", "ci_overflow_image_version_unknown", { region, error: message(error) });
      return undefined;
    }
  }

  /** Waits for RUNNING; answers the overflow runner with its endpoint. */
  private async ready(region: string, vm: RunnerInstance): Promise<RunnerInstance & { endpoint: string }> {
    const deadline = this.now() + (this.d.bootTimeoutMs ?? BOOT_TIMEOUT_MS);
    let current: RunnerInstance | null = vm;
    for (;;) {
      if (current?.state === "RUNNING" && current.endpoint) return current as RunnerInstance & { endpoint: string };
      if (!current || current.state === "TERMINATED" || current.state === "TERMINATING") {
        throw new Error(`the overflow runner ended while starting${current?.stateReason ? ` (${current.stateReason})` : ""}`);
      }
      if (this.now() > deadline) throw new Error(`the overflow runner was not RUNNING after ${Math.round((this.d.bootTimeoutMs ?? BOOT_TIMEOUT_MS) / 1000)} s`);
      await this.sleep(1_000);
      current = await this.d.cloud.get(region, vm.id);
    }
  }

  /**
   * Gives the JIT config to the image's agent (POST /job), retrying while the agent comes up. The
   * size is the job's label: the agent confines the runner (and its containers) to it.
   */
  private async deliver(region: string, vm: RunnerInstance & { endpoint: string }, jitConfig: string, job: OverflowJob): Promise<void> {
    const token = await this.d.cloud.authToken(region, vm.id, AGENT_PORT, TOKEN_MINUTES);
    const base = /^https?:\/\//.test(vm.endpoint) ? vm.endpoint.replace(/\/$/, "") : `https://${vm.endpoint}`;
    const f = this.d.agentFetch ?? fetch;
    const deadline = this.now() + (this.d.bootTimeoutMs ?? BOOT_TIMEOUT_MS);
    let last = "";
    for (;;) {
      try {
        const response = await f(`${base}/job`, {
          method: "POST",
          headers: { "X-aws-proxy-auth": token, "content-type": "application/json" },
          body: JSON.stringify({ jobId: job.jobId, size: job.size, jitConfig }),
          signal: AbortSignal.timeout(10_000),
        });
        // 409: a retried delivery the agent already took.
        if (response.ok || response.status === 409) return;
        last = `agent answered ${response.status}`;
        if (response.status < 500 && response.status !== 404 && response.status !== 429) throw new Error(last);
      } catch (error) {
        if (error instanceof Error && error.message === last) throw error;
        last = message(error);
      }
      if (this.now() > deadline) throw new Error(`the runner agent did not take the job: ${last}`);
      await this.sleep(1_000);
    }
  }

  /**
   * Tears the job's overflow runner down and meters it, from AWS's start to its end (or now); a free
   * one is logged, not posted. Idempotent: terminate of a gone runner is success and the usage post is
   * keyed by the job. Throws when the usage did not reach the edge, so the caller retries.
   */
  async finish(done: OverflowFinish): Promise<CiOverflowUsage | null> {
    const ref = parseRef(done.ref);
    if (!ref) return null;
    const before = await this.d.cloud.get(ref.region, ref.instanceId);
    if (before && before.state !== "TERMINATED") await this.d.cloud.terminate(ref.region, ref.instanceId);
    const after = before && before.state !== "TERMINATED" ? await this.d.cloud.get(ref.region, ref.instanceId) : before;
    const startedAtMs = timeMs(after?.startedAt ?? before?.startedAt) ?? ref.launchedAtMs;
    const endCap = startedAtMs + MAX_DURATION_SECONDS * 1000;
    const endedAtMs = Math.max(startedAtMs, Math.min(timeMs(after?.terminatedAt) ?? this.now(), endCap));
    const usage: CiOverflowUsage = {
      orgId: done.accountId,
      jobId: done.jobId,
      size: done.size,
      region: ref.region,
      instanceId: ref.instanceId,
      startedAtMs,
      endedAtMs,
    };
    const seconds = Math.round((endedAtMs - startedAtMs) / 1000);
    if (done.free) {
      this.log("info", "ci_overflow_warmup_free", { accountId: done.accountId, jobId: done.jobId, size: done.size, region: ref.region, instanceId: ref.instanceId, seconds });
      return usage;
    }
    await this.d.usage(usage);
    this.log("info", "ci_overflow_finished", { accountId: done.accountId, jobId: done.jobId, region: ref.region, instanceId: ref.instanceId, seconds });
    return usage;
  }
}

/** AWS REST-JSON timestamps are epoch seconds; ISO strings are taken too. */
export function timeMs(value: string | number | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") return value < 1e12 ? Math.round(value * 1000) : value;
  const n = Number(value);
  if (Number.isFinite(n)) return timeMs(n);
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
