import { describe, expect, it } from "vitest";

import type { OverflowJob } from "../src/ci-overflow/contract.js";
import {
  admissionCapUsd,
  clientToken,
  MAX_BASELINE_MIB,
  SIZE_IMAGES,
  ciOverflowConfig,
  imageArn,
  tierResources,
  maxDurationSeconds,
  CloudRunnerOverflow,
  parseRef,
  runInput,
  timeMs,
  type CloudRunnerOverflowDeps,
} from "../src/ci-overflow/launcher.js";
import { apiBase, CloudApiError, failsOver, imageArnFor, runnerClient, WIRE, type RunnerClient, type RunnerInstance } from "../src/ci-overflow/provider.js";
import { ciUsageIdempotencyKey, postCiUsage, type CiOverflowUsage } from "../src/ci-overflow/usage.js";
import { hmacSha256Hex } from "../src/edge/runtime-usage.js";

const JIT = "SECRET-JIT-CONFIG-abc123";
const config = { accountId: "123456789012", regions: ["us-east-1", "us-east-2", "us-west-2"], imagePrefix: "oc-ci-runner" };
const job: OverflowJob = {
  accountId: "org-1",
  org: "acme",
  installationId: "42",
  jobId: 9001,
  name: "oc-ovf-9001-abc123",
  size: "2x8",
  labels: ["opencomputer"],
  capUsd: 50,
};

function awsError(status: number, type: string): Response {
  return new Response(JSON.stringify({ message: `${type} happened` }), {
    status,
    headers: { "x-amzn-ErrorType": `${type}:http://internal.amazon.com/coral/`, "content-type": "application/json" },
  });
}

describe("cloud runner client (SigV4 REST)", () => {
  it("signs the run request in the region it calls, with the API's path and body", async () => {
    const seen: Request[] = [];
    const client = runnerClient({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" }, async (r) => {
      seen.push(r);
      return new Response(JSON.stringify({ [WIRE.idField]: "vm-1", state: "PENDING" }), { status: 200 });
    });
    const input = runInput(config, "us-east-2", job);
    const vm = await client.run("us-east-2", input);
    expect(vm.id).toBe("vm-1");
    expect(vm.state).toBe("PENDING");
    const r = seen[0]!;
    expect(r.method).toBe("POST");
    expect(r.url).toBe(`${apiBase("us-east-2")}${WIRE.instances}`);
    expect(apiBase("us-east-2")).toBe(`https://${WIRE.service}.us-east-2.amazonaws.com/${WIRE.apiVersion}`);
    expect(r.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-2\/[a-z0-9-]+\/aws4_request, SignedHeaders=.*host.*x-amz-date/);
    expect(r.headers.get("authorization")).toContain(`/us-east-2/${WIRE.service}/aws4_request`);
    expect(r.headers.get("x-amz-date")).toMatch(/^\d{8}T\d{6}Z$/);
    const body = JSON.parse(await r.text());
    expect(body).toEqual({
      imageIdentifier: imageArnFor("aws", "us-east-2", "123456789012", "oc-ci-runner-8g"),
      clientToken: "oc-ovf-9001-abc123-org-1",
      maximumDurationInSeconds: 360 * 60 + 300,
      idlePolicy: { maxIdleDurationSeconds: 360 * 60 + 300, suspendedDurationSeconds: 60, autoResumeEnabled: false },
      logging: { disabled: {} },
    });
  });

  it("maps AWS errors to their type, treats a gone overflow runner as terminated, and gets auth tokens", async () => {
    const answers = [
      awsError(402, "ServiceQuotaExceededException"),
      awsError(404, "ResourceNotFoundException"),
      awsError(404, "ResourceNotFoundException"),
      new Response(JSON.stringify({ authToken: { "X-aws-proxy-auth": "tok" } })),
    ];
    const seen: Request[] = [];
    const client = runnerClient({ accessKeyId: "A", secretAccessKey: "S", sessionToken: "T" }, async (r) => {
      seen.push(r);
      return answers.shift()!;
    });
    const error = await client.run("us-east-1", runInput(config, "us-east-1", job)).catch((e) => e);
    expect(error).toBeInstanceOf(CloudApiError);
    expect(error.type).toBe("ServiceQuotaExceededException");
    expect(failsOver(error)).toBe(true);
    await expect(client.terminate("us-east-1", "vm-x")).resolves.toBeUndefined();
    await expect(client.get("us-east-1", "vm-x")).resolves.toBeNull();
    await expect(client.authToken("us-east-1", "vm-x", 8080, 15)).resolves.toBe("tok");
    expect(seen[1]!.method).toBe("DELETE");
    expect(seen[1]!.url).toBe(`${apiBase("us-east-1")}${WIRE.instances}/vm-x`);
    expect(seen[3]!.url).toBe(`${apiBase("us-east-1")}${WIRE.instances}/vm-x/auth-token`);
    expect(JSON.parse(await seen[3]!.text())).toEqual({ expirationInMinutes: 15, allowedPorts: [{ port: 8080 }] });
    expect(seen[0]!.headers.get("x-amz-security-token")).toBe("T");
  });

  it("fails over on quota, capacity, throttling and 5xx, not on access or validation", () => {
    for (const type of ["ServiceQuotaExceededException", "InsufficientCapacityException", "ThrottlingException", "TooManyRequestsException"]) {
      expect(failsOver(new CloudApiError(400, type, ""))).toBe(true);
    }
    expect(failsOver(new CloudApiError(503, "Whatever", ""))).toBe(true);
    expect(failsOver(new CloudApiError(403, "AccessDeniedException", ""))).toBe(false);
    expect(failsOver(new CloudApiError(400, "ValidationException", ""))).toBe(false);
    expect(failsOver(new TypeError("fetch failed"))).toBe(true);
  });
});

describe("sizes, durations and config", () => {
  it("runs every size on the 8 GB / 4 vCPU baseline image", () => {
    expect(imageArn(config, "us-east-1", "2x8")).toBe(imageArnFor("aws", "us-east-1", "123456789012", "oc-ci-runner-8g"));
    expect(imageArn(config, "us-east-1", "4x16")).toBe(imageArnFor("aws", "us-east-1", "123456789012", "oc-ci-runner-8g"));
    expect(imageArn(config, "us-east-1", "8x32")).toBe(imageArnFor("aws", "us-east-1", "123456789012", "oc-ci-runner-8g"));
  });

  it("gives 2x8 (ubuntu-latest) 8 GB and 2 vCPU guaranteed, and every size its vCPU and memory at peak", () => {
    const r = tierResources(SIZE_IMAGES["2x8"].tier);
    expect(r.baseline).toEqual({ vcpu: 4, memoryMiB: 8192 });
    expect(r.peak).toEqual({ vcpu: 16, memoryMiB: 32768 });
    expect(r.baseline.memoryMiB).toBeGreaterThanOrEqual(SIZE_IMAGES["2x8"].memoryMiB);
    expect(r.baseline.vcpu).toBeGreaterThanOrEqual(SIZE_IMAGES["2x8"].vcpu);
    for (const size of ["2x8", "4x16", "8x32"] as const) {
      const { tier, vcpu, memoryMiB } = SIZE_IMAGES[size];
      const t = tierResources(tier);
      expect(t.baseline.memoryMiB).toBeLessThanOrEqual(MAX_BASELINE_MIB);
      expect(t.peak.vcpu).toBeGreaterThanOrEqual(vcpu);
      expect(t.peak.memoryMiB).toBeGreaterThanOrEqual(memoryMiB);
      expect(`${String(vcpu)}x${String(memoryMiB / 1024)}`).toBe(size);
    }
  });

  it("bounds an overflow runner by the job's timeout plus grace, at most 8 h", () => {
    expect(maxDurationSeconds(undefined)).toBe(6 * 3600 + 300);
    expect(maxDurationSeconds(30)).toBe(30 * 60 + 300);
    expect(maxDurationSeconds(600)).toBe(8 * 3600);
  });

  it("reads config from the environment, and none without credentials", () => {
    expect(ciOverflowConfig({})).toBeNull();
    expect(ciOverflowConfig({ CI_OVERFLOW_AWS_ACCOUNT_ID: "123456789012", CI_OVERFLOW_AWS_ACCESS_KEY_ID: "A" })).toBeNull();
    const c = ciOverflowConfig({
      CI_OVERFLOW_AWS_ACCOUNT_ID: "123456789012",
      CI_OVERFLOW_AWS_ACCESS_KEY_ID: "A",
      CI_OVERFLOW_AWS_SECRET_ACCESS_KEY: "S",
      CI_OVERFLOW_REGIONS: "us-east-1, us-west-2,not a region",
    })!;
    expect(c.regions).toEqual(["us-east-1", "us-west-2"]);
    expect(c.imagePrefix).toBe("oc-ci-runner");
    expect(ciOverflowConfig({ CI_OVERFLOW_AWS_ACCOUNT_ID: "1", CI_OVERFLOW_AWS_ACCESS_KEY_ID: "A", CI_OVERFLOW_AWS_SECRET_ACCESS_KEY: "S" })).toBeNull();
  });

  it("reads AWS timestamps in seconds or ISO", () => {
    expect(timeMs(1_765_000_000)).toBe(1_765_000_000_000);
    expect(timeMs(1_765_000_000_123)).toBe(1_765_000_000_123);
    expect(timeMs("2026-12-11T00:00:00Z")).toBe(Date.parse("2026-12-11T00:00:00Z"));
    expect(timeMs(undefined)).toBeNull();
  });
});

interface Fake {
  deps: CloudRunnerOverflowDeps;
  calls: string[];
  logs: string[];
  usage: CiOverflowUsage[];
  agentBodies: string[];
  removed: number[];
}

function fake(opts: {
  runAnswers?: Record<string, () => RunnerInstance>;
  states?: RunnerInstance[];
  admission?: { allowed: boolean; reason: string | null };
  agent?: Response[];
}): Fake {
  const calls: string[] = [];
  const logs: string[] = [];
  const usage: CiOverflowUsage[] = [];
  const agentBodies: string[] = [];
  const removed: number[] = [];
  const states = [...(opts.states ?? [])];
  let clock = 1_000_000;
  const cloud: RunnerClient = {
    async run(region) {
      calls.push(`run ${region}`);
      const answer = opts.runAnswers?.[region];
      if (!answer) throw new CloudApiError(400, "ServiceQuotaExceededException", "quota");
      return answer();
    },
    async get(region, id) {
      calls.push(`get ${region} ${id}`);
      return states.shift() ?? { id: id, state: "RUNNING", endpoint: "vm.example" };
    },
    async terminate(region, id) {
      calls.push(`terminate ${region} ${id}`);
    },
    async authToken(region, id) {
      calls.push(`token ${region} ${id}`);
      return "proxy-token";
    },
  };
  const agent = [...(opts.agent ?? [])];
  const deps: CloudRunnerOverflowDeps = {
    config,
    cloud,
    admission: async () => opts.admission ?? { allowed: true, reason: null },
    jitRunner: async () => ({ runnerId: 77, encodedJitConfig: JIT }),
    removeRunner: async (_job, id) => void removed.push(id),
    usage: async (u) => void usage.push(u),
    agentFetch: (async (_url: string, init: RequestInit) => {
      agentBodies.push(String(init.body));
      return agent.shift() ?? new Response("{}", { status: 200 });
    }) as unknown as typeof fetch,
    now: () => (clock += 100),
    sleep: async () => {},
    log: (_level, event, fields) => void logs.push(JSON.stringify({ event, ...fields })),
  };
  return { deps, calls, logs, usage, agentBodies, removed };
}

describe("CloudRunnerOverflow.launch", () => {
  it("refuses without touching AWS when billing says no", async () => {
    const f = fake({ admission: { allowed: false, reason: "cap_reached" } });
    expect(await new CloudRunnerOverflow(f.deps).launch(job)).toEqual({
      outcome: "refused",
      reason: "overflow was refused: this month's overflow cap is reached",
      code: "cap_reached",
    });
    expect(f.calls).toEqual([]);
  });

  it("names billing's refusals with the dashboard's codes", async () => {
    const out = async (reason: string) => new CloudRunnerOverflow(fake({ admission: { allowed: false, reason } }).deps).launch(job);
    expect(await out("insufficient_credits")).toMatchObject({ outcome: "refused", code: "credits_empty", reason: expect.stringContaining("credits are empty") });
    expect(await out("cap_reached")).toMatchObject({ outcome: "refused", code: "cap_reached" });
    expect(await out("halted")).toMatchObject({ outcome: "refused", code: "billing_halted" });
    expect(await out("billing_unavailable")).toMatchObject({ outcome: "unavailable", code: "overflow_unavailable" });
  });

  it("asks admission with the cap less what unmetered overflow jobs and this launch reserve", async () => {
    const caps: number[] = [];
    const f = fake({ runAnswers: { "us-east-1": () => ({ id: "vm-1", state: "RUNNING", endpoint: "vm-1.example" }) } });
    f.deps.admission = async (_account, cap) => {
      caps.push(cap);
      return { allowed: true, reason: null };
    };
    await new CloudRunnerOverflow(f.deps).launch({ ...job, size: "4x16", capUsd: 50, reservedUsd: 1.5 });
    // 4x16 is 2 units: 30 minutes reserved is 30 x 2 x $0.0012 = $0.072.
    expect(caps).toEqual([50 - 1.5 - 0.072]);
    expect(admissionCapUsd({ ...job, capUsd: 0.01 })).toBeLessThan(0);
  });

  it("launches a free job (its computer is preparing) without asking billing", async () => {
    const f = fake({ admission: { allowed: false, reason: "insufficient_credits" }, runAnswers: { "us-east-1": () => ({ id: "vm-1", state: "RUNNING", endpoint: "vm-1.example" }) } });
    let asked = 0;
    f.deps.admission = async () => {
      asked++;
      return { allowed: false, reason: "insufficient_credits" };
    };
    expect(await new CloudRunnerOverflow(f.deps).launch({ ...job, capUsd: 0, free: true })).toMatchObject({ outcome: "launched" });
    expect(asked).toBe(0);
  });

  it("answers the runner it registered under its name, and another runner is another overflow runner", async () => {
    const names: string[] = [];
    const f = fake({ runAnswers: { "us-east-1": () => ({ id: "vm-1", state: "RUNNING", endpoint: "vm-1.example" }) } });
    f.deps.jitRunner = async (_job, name) => {
      names.push(name);
      return { runnerId: 77, encodedJitConfig: JIT };
    };
    const out = await new CloudRunnerOverflow(f.deps).launch({ ...job, jobId: 9002, name: "oc-ovf-9002-def456" });
    expect(out).toMatchObject({ outcome: "launched", runnerId: 77, runnerName: "oc-ovf-9002-def456" });
    expect(names).toEqual(["oc-ovf-9002-def456"]);
    expect(clientToken(job)).toBe("oc-ovf-9001-abc123-org-1");
    expect(clientToken({ ...job, name: "oc-ovf-9002-def456" })).toBe("oc-ovf-9002-def456-org-1");
    expect(clientToken({ ...job, accountId: "x".repeat(80) })).toHaveLength(64);
  });

  it("fails over to the next region on quota, then hands the JIT config to the agent only", async () => {
    const f = fake({
      runAnswers: { "us-east-2": () => ({ id: "vm-2", state: "PENDING" }) },
      states: [{ id: "vm-2", state: "PENDING" }, { id: "vm-2", state: "RUNNING", endpoint: "vm-2.example" }],
      agent: [new Response("", { status: 503 }), new Response("{}", { status: 200 })],
    });
    const out = await new CloudRunnerOverflow(f.deps).launch(job);
    expect(out.outcome).toBe("launched");
    expect(parseRef((out as { ref: string }).ref)).toMatchObject({ region: "us-east-2", instanceId: "vm-2" });
    expect(f.calls.slice(0, 2)).toEqual(["run us-east-1", "run us-east-2"]);
    expect(f.calls).toContain("token us-east-2 vm-2");
    expect(f.agentBodies).toHaveLength(2);
    expect(JSON.parse(f.agentBodies[1]!)).toEqual({ jobId: 9001, size: "2x8", jitConfig: JIT });
    expect(f.logs.join("\n")).not.toContain(JIT);
    expect((out as { ref: string }).ref).not.toContain(JIT);
  });

  it("stops at an error that is not about capacity", async () => {
    const f = fake({});
    f.deps.cloud.run = async (region) => {
      f.calls.push(`run ${region}`);
      throw new CloudApiError(403, "AccessDeniedException", "no");
    };
    const out = await new CloudRunnerOverflow(f.deps).launch(job);
    expect(out.outcome).toBe("unavailable");
    expect(f.calls).toEqual(["run us-east-1"]);
  });

  it("is unavailable when every region is out of quota", async () => {
    const f = fake({});
    const out = await new CloudRunnerOverflow(f.deps).launch(job);
    expect(out).toMatchObject({ outcome: "unavailable" });
    expect(f.calls).toEqual(["run us-east-1", "run us-east-2", "run us-west-2"]);
  });

  it("terminates the overflow runner and deletes the JIT runner when it dies while starting", async () => {
    const f = fake({
      runAnswers: { "us-east-1": () => ({ id: "vm-1", state: "PENDING" }) },
      states: [{ id: "vm-1", state: "TERMINATED", stateReason: "boom" }],
    });
    const out = await new CloudRunnerOverflow(f.deps).launch(job);
    expect(out.outcome).toBe("unavailable");
    expect(f.calls).toContain("terminate us-east-1 vm-1");
    expect(f.removed).toEqual([77]);
    expect(f.logs.join("\n")).not.toContain(JIT);
  });

  it("gives up on an agent that refuses the job, without leaking the config", async () => {
    const f = fake({
      runAnswers: { "us-east-1": () => ({ id: "vm-1", state: "RUNNING", endpoint: "vm-1.example" }) },
      agent: [new Response("bad", { status: 400 })],
    });
    const out = await new CloudRunnerOverflow(f.deps).launch(job);
    expect(out).toMatchObject({ outcome: "unavailable" });
    expect(JSON.stringify(out)).not.toContain(JIT);
    expect(f.calls).toContain("terminate us-east-1 vm-1");
  });
});

describe("CloudRunnerOverflow.finish", () => {
  it("terminates and meters from AWS's start to its end", async () => {
    const f = fake({
      states: [
        { id: "vm-1", state: "RUNNING", startedAt: 1_765_000_000 },
        { id: "vm-1", state: "TERMINATED", startedAt: 1_765_000_000, terminatedAt: 1_765_000_000 + 754 },
      ],
    });
    const usage = await new CloudRunnerOverflow(f.deps).finish({ accountId: "org-1", jobId: 9001, size: "4x16", ref: "us-east-1/vm-1/1764999999000" });
    expect(f.calls).toEqual(["get us-east-1 vm-1", "terminate us-east-1 vm-1", "get us-east-1 vm-1"]);
    expect(usage).toEqual({
      orgId: "org-1",
      jobId: 9001,
      size: "4x16",
      region: "us-east-1",
      instanceId: "vm-1",
      startedAtMs: 1_765_000_000_000,
      endedAtMs: 1_765_000_754_000,
    });
    expect(f.usage).toHaveLength(1);
  });

  it("ends a free runner and logs its minutes, posting no usage", async () => {
    const f = fake({
      states: [
        { id: "vm-1", state: "RUNNING", startedAt: 1_765_000_000 },
        { id: "vm-1", state: "TERMINATED", startedAt: 1_765_000_000, terminatedAt: 1_765_000_000 + 754 },
      ],
    });
    f.deps.usage = async () => {
      throw new Error("a free runner is never metered");
    };
    const usage = await new CloudRunnerOverflow(f.deps).finish({ accountId: "org-1", jobId: 9001, size: "4x16", ref: "us-east-1/vm-1/1764999999000", free: true });
    expect(f.calls).toContain("terminate us-east-1 vm-1");
    expect(usage).toMatchObject({ jobId: 9001, endedAtMs: 1_765_000_754_000 });
    expect(f.logs.map((l) => JSON.parse(l) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ event: "ci_overflow_warmup_free", accountId: "org-1", jobId: 9001, size: "4x16", seconds: 754 }),
    );
  });

  it("falls back to the launch time and caps at 8 h when AWS has forgotten the overflow runner", async () => {
    const f = fake({ states: [null as unknown as RunnerInstance] });
    f.deps.cloud.get = async () => null;
    f.deps.now = () => 1_000 + 20 * 3600 * 1000;
    const usage = await new CloudRunnerOverflow(f.deps).finish({ accountId: "org-1", jobId: 1, size: "2x8", ref: "us-east-1/vm-9/1000" });
    expect(usage!.startedAtMs).toBe(1000);
    expect(usage!.endedAtMs).toBe(1000 + 8 * 3600 * 1000);
  });
});

describe("postCiUsage", () => {
  it("signs `${ts}.${path}.${body}` like agent runtime usage and keys by the job", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    await postCiUsage(
      { OPENCOMPUTER_APP_URL: "https://app.example", BLUE_USAGE_HMAC_SECRET: "s3cret" },
      { orgId: "org-1", jobId: 5, size: "2x8", region: "us-east-1", instanceId: "vm", startedAtMs: 0, endedAtMs: 60_000 },
      (async (url: URL, init: RequestInit) => {
        seen = { url: String(url), init };
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    );
    expect(seen!.url).toBe("https://app.example/internal/ci-usage");
    const headers = seen!.init.headers as Record<string, string>;
    const body = String(seen!.init.body);
    expect(headers["X-Signature"]).toBe(await hmacSha256Hex("s3cret", `${headers["X-Timestamp"]}./internal/ci-usage.${body}`));
    expect(JSON.parse(body)).toMatchObject({ org_id: "org-1", job_id: 5, size: "2x8", idempotency_key: ciUsageIdempotencyKey("org-1", 5) });
  });
});
