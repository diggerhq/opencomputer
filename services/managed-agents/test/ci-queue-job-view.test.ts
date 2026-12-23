// Work 168 PR 4: a CI job as the dashboard's /ci page shows it (src/actors/ci-queue/job-view.ts).

import { describe, expect, it } from "vitest";

import { jobStatus, jobView } from "../src/actors/ci-queue/job-view.js";
import type { CiJob } from "../src/actors/ci-queue/store.js";

const T0 = 1_700_000_000_000;

const job = (over: Partial<CiJob> = {}): CiJob => ({
  jobId: 7,
  runId: 9,
  installationId: "ghi_1",
  org: "acme",
  repository: "acme/app",
  privateRepository: true,
  headSha: "a".repeat(40),
  labels: ["self-hosted", "opencomputer-4cpu"],
  size: "4x16",
  units: 2,
  state: "queued",
  queuedAt: T0,
  deadline: T0 + 300_000,
  runnerId: null,
  runnerName: null,
  assignedAt: null,
  startedAt: null,
  endedAt: null,
  reason: null,
  workflow: "CI",
  jobName: "test",
  url: "https://github.com/acme/app/actions/runs/9/job/7",
  conclusion: null,
  failCode: null,
  ranOn: null,
  pool: '["acme","opencomputer-4cpu","self-hosted"]',
  checkedAt: null,
  rejectText: null,
  ...over,
});

describe("CI job view", () => {
  it("names states as the dashboard does", () => {
    expect(jobStatus(job())).toBe("queued");
    expect(jobStatus(job({ state: "running", ranOn: "overflow" }))).toBe("running");
    expect(jobStatus(job({ state: "done", conclusion: "success" }))).toBe("succeeded");
    expect(jobStatus(job({ state: "done", conclusion: "cancelled" }))).toBe("cancelled");
    expect(jobStatus(job({ state: "done", reason: "timed out" }))).toBe("failed");
  });

  it("a job OpenComputer failed stays failed with its reason, whatever GitHub says later", () => {
    const j = job({ state: "done", conclusion: "cancelled", failCode: "overflow_off", reason: "No slot. Turn on overflow." });
    expect(jobView(j, T0)).toMatchObject({ status: "failed", reason: "overflow_off", message: "No slot. Turn on overflow." });
  });

  it("shows the opencomputer label, the run's minutes and when it was queued", () => {
    const v = jobView(job({ state: "running", ranOn: "computer", startedAt: T0 + 60_000 }), T0 + 60_000 + 90_000);
    expect(v).toEqual({
      id: "7",
      repository: "acme/app",
      workflow: "CI",
      job: "test",
      label: "opencomputer-4cpu",
      ranOn: "computer",
      status: "running",
      reason: null,
      message: null,
      minutes: 1.5,
      url: "https://github.com/acme/app/actions/runs/9/job/7",
      at: new Date(T0).toISOString(),
    });
  });
});
