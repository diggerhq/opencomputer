// Work 168 PR 4: the installation index (src/edge/github-installation-index.ts) and the
// `workflow_job` webhook's path to an organization's CI queue (src/edge/ci-webhook.ts).

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { CiJobEvent } from "../src/actors/ci-queue/contract.js";
import { chooseHolder, ciSizeOf, parseWorkflowJob, receiveWorkflowJob } from "../src/edge/ci-webhook.js";
import { holdersOf, reconcileInstallationIndex } from "../src/edge/github-installation-index.js";

/** D1 on node:sqlite, with the index's migrations applied. */
function indexDb(): D1Database {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0010_github_installation_orgs.sql", "0011_github_installation_orgs_account.sql"]) {
    db.exec(readFileSync(fileURLToPath(new URL(`../migrations/${file}`, import.meta.url).href), "utf8"));
  }
  const prepared = (sql: string, binds: unknown[] = []) => ({
    bind: (...b: unknown[]) => prepared(sql, b),
    all: async <T>() => ({ results: db.prepare(sql).all(...(binds as never[])) as T[] }),
    run: async () => {
      db.prepare(sql).run(...(binds as never[]));
      return {};
    },
  });
  return {
    prepare: (sql: string) => prepared(sql),
    batch: async (statements: { run(): Promise<unknown> }[]) => {
      for (const s of statements) await s.run();
      return [];
    },
  } as unknown as D1Database;
}

const payload = (over: Record<string, unknown> = {}, job: Record<string, unknown> = {}) => ({
  action: "queued",
  installation: { id: 42 },
  organization: { login: "acme" },
  repository: { id: 7, full_name: "acme/app", private: true },
  workflow_job: { id: 5, run_id: 9, head_sha: "a".repeat(40), labels: ["opencomputer-4cpu"], runner_id: null, runner_name: null, ...job },
  ...over,
});

describe("installation index", () => {
  it("reconciles one account's rows to exactly its installations, leaving other accounts' alone", async () => {
    const db = indexDb();
    await reconcileInstallationIndex(db, "org_b", [{ githubInstallationId: 42, installationId: "ghi_b" }]);
    expect(await reconcileInstallationIndex(db, "org_a", [{ githubInstallationId: 42, installationId: "ghi_a" }, { githubInstallationId: 43, installationId: "ghi_a2" }])).toEqual({ written: 2, removed: 0 });
    expect(await holdersOf(db, 42)).toEqual([{ accountId: "org_a", installationId: "ghi_a" }, { accountId: "org_b", installationId: "ghi_b" }]);
    expect(await reconcileInstallationIndex(db, "org_a", [{ githubInstallationId: 43, installationId: "ghi_a2" }])).toEqual({ written: 1, removed: 1 });
    expect(await holdersOf(db, 42)).toEqual([{ accountId: "org_b", installationId: "ghi_b" }]);
    expect(await holdersOf(db, 43)).toEqual([{ accountId: "org_a", installationId: "ghi_a2" }]);
  });
});

describe("workflow_job parsing", () => {
  it("reads the size from the labels; the largest wins; an unknown opencomputer label is not ours", () => {
    expect(ciSizeOf(["self-hosted", "opencomputer"])).toBe("2x8");
    expect(ciSizeOf(["opencomputer", "OpenComputer-8cpu"])).toBe("8x32");
    expect(ciSizeOf(["opencomputer-4cpu"])).toBe("4x16");
    expect(ciSizeOf(["ubuntu-latest"])).toBeNull();
    expect(ciSizeOf(["opencomputer", "opencomputer-gpu"])).toBeNull();
  });

  it("reads the job, its organization and whether the repository is private", () => {
    expect(parseWorkflowJob(payload(), "d1")).toMatchObject({ action: "queued", deliveryId: "d1", jobId: 5, runId: 9, githubInstallationId: 42, org: "acme", repository: "acme/app", privateRepository: true, size: "4x16", labels: ["opencomputer-4cpu"] });
    expect(parseWorkflowJob(payload({ organization: undefined, repository: { full_name: "me/x" } }), "d1")).toMatchObject({ org: null, privateRepository: false });
    expect(parseWorkflowJob(payload({ action: "in_progress" }, { runner_id: 77, runner_name: "oc-5" }), "d2")).toMatchObject({ runnerId: 77, runnerName: "oc-5" });
    expect(parseWorkflowJob(payload({ action: "waiting" }), "d1")).toEqual({ skip: "action" });
    expect(parseWorkflowJob(payload({}, { labels: ["ubuntu-latest"] }), "d1")).toEqual({ skip: "labels" });
    expect(parseWorkflowJob(payload(), null)).toEqual({ skip: "delivery" });
  });

  it("a queued job goes to the first holder with CI on, else the first", async () => {
    const holders = [{ accountId: "a", installationId: "1" }, { accountId: "b", installationId: "2" }];
    expect(await chooseHolder(holders, async (id) => id === "b")).toEqual(holders[1]);
    expect(await chooseHolder(holders, async () => false)).toEqual(holders[0]);
    expect(await chooseHolder(holders, async () => Promise.reject(new Error("down")))).toEqual(holders[0]);
    expect(await chooseHolder([], async () => true)).toBeNull();
  });
});

describe("receiveWorkflowJob", () => {
  function env(holders: [string, string][], enabled: string[]) {
    const db = indexDb();
    const events: { accountId: string; event: CiJobEvent }[] = [];
    const queue = (name: string) => ({
      jobEvent: vi.fn(async (accountId: string, event: CiJobEvent) => {
        expect(accountId).toBe(name);
        events.push({ accountId, event });
        return { outcome: "taken" as const, state: "queued" };
      }),
    });
    return {
      events,
      ready: Promise.all(holders.map(([account, ghi]) => reconcileInstallationIndex(db, account, [{ githubInstallationId: 42, installationId: ghi }]))),
      env: {
        SERVERLESS_AGENTS_DB: db,
        CI_QUEUE: { getByName: (name: string) => queue(name) },
        ORGS: { getByName: (name: string) => ({ ciSettings: async () => ({ enabled: enabled.includes(name), overflow: false, overflowCapUsd: 50 }) }) },
      } as never,
    };
  }

  it("hands a queued job to the holder with CI on, with that holder's installation id", async () => {
    const t = env([["org_a", "ghi_a"], ["org_b", "ghi_b"]], ["org_b"]);
    await t.ready;
    expect(await receiveWorkflowJob(t.env, payload(), "d1")).toEqual({ handled: true, outcomes: [{ outcome: "taken", state: "queued" }] });
    expect(t.events).toHaveLength(1);
    expect(t.events[0]).toMatchObject({ accountId: "org_b", event: { installationId: "ghi_b", jobId: 5, size: "4x16" } });
  });

  it("later events go to every holder", async () => {
    const t = env([["org_a", "ghi_a"], ["org_b", "ghi_b"]], ["org_b"]);
    await t.ready;
    await receiveWorkflowJob(t.env, payload({ action: "completed" }, { runner_id: 3, conclusion: "success" }), "d2");
    expect(t.events.map((e) => e.accountId)).toEqual(["org_a", "org_b"]);
  });

  it("an installation no organization holds, or a deployment without CI_QUEUE, is not handled", async () => {
    const t = env([], []);
    expect(await receiveWorkflowJob(t.env, payload(), "d1")).toEqual({ handled: false, skip: "no_organization" });
    expect(await receiveWorkflowJob({ SERVERLESS_AGENTS_DB: indexDb() } as never, payload(), "d1")).toEqual({ handled: false, skip: "not_deployed" });
  });
});
