// CI overflow on AWS Lambda MicroVMs (work 168 PR 5): when the organization's computer has no free
// CI slot, the router hands the job here. One job, one MicroVM, one just-in-time runner.
//
// launch: billing admission (credits and the monthly cap, api-edge) -> RunMicrovm in the first
// region that takes it (quota, capacity and throttling fail over to the next) -> the JIT runner is
// minted while the MicroVM boots -> once it is RUNNING, the JIT config goes to the image's agent on
// port 8080 through an auth token. Any failure after RunMicrovm terminates the MicroVM and deletes
// the runner, so a refused or broken launch leaves nothing behind.
//
// finish: terminate (idempotent), then post the MicroVM's minutes to api-edge, which meters them.
//
// Invariants:
// - The JIT config is a credential: it goes only into the agent's request body, never into a log,
//   an error message or the ref.
// - clientToken is the job: a retried launch of the same job is the same MicroVM.
// - AWS bounds every MicroVM: maximumDurationInSeconds is the job's timeout plus grace, at most
//   8 h. The idle policy never suspends a running job (idle counts only inbound traffic, and a job
//   has none) but ends a suspended one quickly.
// - Credentials, account and regions come from the environment; nothing names an account.

import type { CiSize, OverflowFinish, OverflowJob, OverflowLaunch, OverflowLauncher } from "./contract.js";
import { failsOver, type Microvm, type MicrovmsClient, type RunMicrovmInput } from "./microvms.js";
import type { CiOverflowUsage } from "./usage.js";

export const AGENT_PORT = 8080;
export const MAX_DURATION_SECONDS = 8 * 60 * 60;
export const DEFAULT_TIMEOUT_MINUTES = 360;
export const GRACE_SECONDS = 5 * 60;
export const BOOT_TIMEOUT_MS = 120_000;
export const TOKEN_MINUTES = 15;

/**
 * A MicroVM's baseline is set by its image's memory, one vCPU per 2 GB, and it bursts to 4x.
 * The largest baseline is 8 GB / 4 vCPU (bursting to 32 GB / 16 vCPU), so 8x32 runs on it too.
 */
export const SIZE_IMAGES: Record<CiSize, { tier: "4g" | "8g"; memoryMiB: number; baselineVcpu: number }> = {
  "2x8": { tier: "4g", memoryMiB: 4096, baselineVcpu: 2 },
  "4x16": { tier: "8g", memoryMiB: 8192, baselineVcpu: 4 },
  "8x32": { tier: "8g", memoryMiB: 8192, baselineVcpu: 4 },
};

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
  return `arn:${config.partition ?? "aws"}:lambda:${region}:${config.accountId}:microvm-image:${config.imagePrefix}-${SIZE_IMAGES[size].tier}`;
}

/** The job's timeout (GitHub's 6 h default when unknown) plus grace, at most AWS's 8 h. */
export function maxDurationSeconds(timeoutMinutes: number | undefined): number {
  const minutes = timeoutMinutes && timeoutMinutes > 0 ? timeoutMinutes : DEFAULT_TIMEOUT_MINUTES;
  return Math.min(MAX_DURATION_SECONDS, Math.ceil(minutes * 60) + GRACE_SECONDS);
}

export function runInput(config: CiOverflowConfig, region: string, job: OverflowJob): RunMicrovmInput {
  const maximumDurationInSeconds = maxDurationSeconds(job.timeoutMinutes);
  return {
    imageIdentifier: imageArn(config, region, job.size),
    ...(config.imageVersion ? { imageVersion: config.imageVersion } : {}),
    clientToken: `oc-ci-${job.accountId}-${job.jobId}`.slice(0, 64),
    maximumDurationInSeconds,
    idlePolicy: { maxIdleDurationSeconds: maximumDurationInSeconds, suspendedDurationSeconds: 60, autoResumeEnabled: false },
    // The runner's own log (with the job's output) stays in GitHub; the MicroVM's console is not kept.
    logging: { disabled: {} },
  };
}

/** `region/microvmId/launchedAtMs`. */
export function overflowRef(region: string, microvmId: string, launchedAtMs: number): string {
  return `${region}/${microvmId}/${launchedAtMs}`;
}

export function parseRef(ref: string): { region: string; microvmId: string; launchedAtMs: number } | null {
  const [region, microvmId, launched] = ref.split("/");
  const launchedAtMs = Number(launched);
  if (!region || !microvmId || !Number.isFinite(launchedAtMs)) return null;
  return { region, microvmId, launchedAtMs };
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

export interface MicrovmOverflowDeps {
  config: CiOverflowConfig;
  microvms: MicrovmsClient;
  admission(accountId: string, capUsd: number): Promise<CiOverflowAdmission>;
  /** A repository- or organization-level JIT runner for the job, with its labels. */
  jitRunner(job: OverflowJob, name: string): Promise<JitRunner>;
  removeRunner(job: OverflowJob, runnerId: number): Promise<void>;
  usage(usage: CiOverflowUsage): Promise<void>;
  /** The MicroVM agent's HTTP: `fetch` in production. */
  agentFetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  bootTimeoutMs?: number;
  log?: (level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>) => void;
}

export class MicrovmOverflow implements OverflowLauncher {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: NonNullable<MicrovmOverflowDeps["log"]>;

  constructor(private readonly d: MicrovmOverflowDeps) {
    this.now = d.now ?? (() => Date.now());
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = d.log ?? (() => {});
  }

  async launch(job: OverflowJob): Promise<OverflowLaunch> {
    let admission: CiOverflowAdmission;
    try {
      admission = await this.d.admission(job.accountId, job.capUsd);
    } catch (error) {
      return { outcome: "unavailable", reason: `billing admission failed: ${message(error)}` };
    }
    if (!admission.allowed) return { outcome: "refused", reason: admission.reason ?? "overflow is not allowed" };

    const placed = await this.place(job);
    if ("reason" in placed) return { outcome: "unavailable", reason: placed.reason };
    const { region, vm, launchedAtMs } = placed;
    let runner: JitRunner | undefined;
    try {
      // Minted while the MicroVM boots.
      const [minted, ready] = await Promise.allSettled([
        this.d.jitRunner(job, `oc-overflow-${job.jobId}`),
        this.ready(region, vm),
      ]);
      if (minted.status === "fulfilled") runner = minted.value;
      if (minted.status === "rejected") throw minted.reason;
      if (ready.status === "rejected") throw ready.reason;
      await this.deliver(region, ready.value, minted.value.encodedJitConfig, job.jobId);
      this.log("info", "ci_overflow_launched", { accountId: job.accountId, jobId: job.jobId, region, microvmId: vm.microvmId, bootMs: this.now() - launchedAtMs });
      return { outcome: "launched", ref: overflowRef(region, vm.microvmId, launchedAtMs) };
    } catch (error) {
      this.log("warn", "ci_overflow_start_failed", { accountId: job.accountId, jobId: job.jobId, region, microvmId: vm.microvmId, error: message(error) });
      await this.d.microvms.terminate(region, vm.microvmId).catch(() => {});
      if (runner) await this.d.removeRunner(job, runner.runnerId).catch(() => {});
      return { outcome: "unavailable", reason: `the overflow runner did not start: ${message(error)}` };
    }
  }

  /** RunMicrovm in the first region that takes it. */
  private async place(job: OverflowJob): Promise<{ region: string; vm: Microvm; launchedAtMs: number } | { reason: string }> {
    const errors: string[] = [];
    for (const region of this.d.config.regions) {
      try {
        const launchedAtMs = this.now();
        const vm = await this.d.microvms.run(region, runInput(this.d.config, region, job));
        return { region, vm, launchedAtMs };
      } catch (error) {
        errors.push(`${region}: ${message(error)}`);
        this.log("warn", "ci_overflow_region_refused", { accountId: job.accountId, jobId: job.jobId, region, error: message(error), failover: failsOver(error) });
        if (!failsOver(error)) break;
      }
    }
    return { reason: `no region took the MicroVM (${errors.join("; ")})` };
  }

  /** Waits for RUNNING; answers the MicroVM with its endpoint. */
  private async ready(region: string, vm: Microvm): Promise<Microvm & { endpoint: string }> {
    const deadline = this.now() + (this.d.bootTimeoutMs ?? BOOT_TIMEOUT_MS);
    let current: Microvm | null = vm;
    for (;;) {
      if (current?.state === "RUNNING" && current.endpoint) return current as Microvm & { endpoint: string };
      if (!current || current.state === "TERMINATED" || current.state === "TERMINATING") {
        throw new Error(`the MicroVM ended while starting${current?.stateReason ? ` (${current.stateReason})` : ""}`);
      }
      if (this.now() > deadline) throw new Error(`the MicroVM was not RUNNING after ${Math.round((this.d.bootTimeoutMs ?? BOOT_TIMEOUT_MS) / 1000)} s`);
      await this.sleep(1_000);
      current = await this.d.microvms.get(region, vm.microvmId);
    }
  }

  /** Gives the JIT config to the image's agent (POST /job), retrying while the agent comes up. */
  private async deliver(region: string, vm: Microvm & { endpoint: string }, jitConfig: string, jobId: number): Promise<void> {
    const token = await this.d.microvms.authToken(region, vm.microvmId, AGENT_PORT, TOKEN_MINUTES);
    const base = /^https?:\/\//.test(vm.endpoint) ? vm.endpoint.replace(/\/$/, "") : `https://${vm.endpoint}`;
    const f = this.d.agentFetch ?? fetch;
    const deadline = this.now() + (this.d.bootTimeoutMs ?? BOOT_TIMEOUT_MS);
    let last = "";
    for (;;) {
      try {
        const response = await f(`${base}/job`, {
          method: "POST",
          headers: { "X-aws-proxy-auth": token, "content-type": "application/json" },
          body: JSON.stringify({ jobId, jitConfig }),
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
   * Tears the job's MicroVM down and meters it, from AWS's start to its end (or now). Idempotent:
   * terminate of a gone MicroVM is success and the usage post is keyed by the job. Throws when the
   * usage did not reach the edge, so the caller retries.
   */
  async finish(done: OverflowFinish): Promise<CiOverflowUsage | null> {
    const ref = parseRef(done.ref);
    if (!ref) return null;
    const before = await this.d.microvms.get(ref.region, ref.microvmId);
    if (before && before.state !== "TERMINATED") await this.d.microvms.terminate(ref.region, ref.microvmId);
    const after = before && before.state !== "TERMINATED" ? await this.d.microvms.get(ref.region, ref.microvmId) : before;
    const startedAtMs = timeMs(after?.startedAt ?? before?.startedAt) ?? ref.launchedAtMs;
    const endCap = startedAtMs + MAX_DURATION_SECONDS * 1000;
    const endedAtMs = Math.max(startedAtMs, Math.min(timeMs(after?.terminatedAt) ?? this.now(), endCap));
    const usage: CiOverflowUsage = {
      orgId: done.accountId,
      jobId: done.jobId,
      size: done.size,
      region: ref.region,
      microvmId: ref.microvmId,
      startedAtMs,
      endedAtMs,
    };
    await this.d.usage(usage);
    this.log("info", "ci_overflow_finished", { accountId: done.accountId, jobId: done.jobId, region: ref.region, microvmId: ref.microvmId, seconds: Math.round((endedAtMs - startedAtMs) / 1000) });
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
