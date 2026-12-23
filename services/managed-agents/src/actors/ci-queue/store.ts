// The CI queue's SQLite (work 168): the organization's jobs, keyed by GitHub's job id, the runners
// the queue made for them, and the webhook deliveries it took. One CiQueue per organization, so every
// row is that organization's.
//
// GitHub is the queue: it hands any idle runner to any queued job whose labels it covers, so a job is
// never bound to a runner here until GitHub says which runner it started on (`in_progress`). Runners
// are counted per pool (the organization and the job's exact labels) against the jobs waiting in it.
//
// Invariants:
// - One row per GitHub job: a redelivered `queued` finds its row and changes nothing.
// - Slot units count against the computer while a computer runner is not `gone`, whatever job it runs.
// - A runner's name is unique; it is the GitHub runner's name and, on the computer, oc-ci's key for its
//   clone (`slot_key`), so no two runners ever share a slot key.
// - An overflow runner keeps its ref (`overflow_ref`) until overflow has ended and metered it; while
//   it is kept it counts against the organization's overflow cap, unless it is `free` (never metered).
// - No secret is stored: a JIT config is passed on and dropped.

import type { CalvinCiSize } from "../../host-protocol/frames.js";
import type { CiJobState, CiJobView } from "./contract.js";
import { jobView } from "./job-view.js";

export interface CiJobRow {
  [key: string]: SqlStorageValue;
  job_id: number;
  run_id: number;
  installation_id: string;
  org: string | null;
  repository: string;
  private_repo: number;
  head_sha: string;
  labels: string;
  size: string;
  units: number;
  state: string;
  queued_at: number;
  deadline: number;
  runner_id: number | null;
  runner_name: string | null;
  assigned_at: number | null;
  started_at: number | null;
  ended_at: number | null;
  reason: string | null;
  workflow: string | null;
  job_name: string | null;
  url: string | null;
  conclusion: string | null;
  fail_code: string | null;
  ran_on: string | null;
  overflow_ref: string | null;
  overflow_attempt: number | null;
  pool: string | null;
  checked_at: number | null;
  reject_text: string | null;
}

export interface CiJob {
  jobId: number;
  runId: number;
  installationId: string;
  org: string | null;
  repository: string;
  privateRepository: boolean;
  headSha: string;
  labels: string[];
  size: CalvinCiSize;
  units: number;
  state: CiJobState;
  queuedAt: number;
  deadline: number;
  /** The runner GitHub started it on (from `in_progress`), when it is one of ours or we learned it. */
  runnerId: number | null;
  runnerName: string | null;
  assignedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  /** Why it waits, or why it failed, in words. */
  reason: string | null;
  workflow: string | null;
  jobName: string | null;
  /** The job on GitHub. */
  url: string | null;
  /** GitHub's, on `completed`. */
  conclusion: string | null;
  /** Why OpenComputer failed it, as the dashboard names it (web lib/ci.ts CI_REASONS). */
  failCode: string | null;
  /** Where it ran: `computer` or `overflow`. */
  ranOn: string | null;
  /** The runner pool it waits in: its organization and its exact labels (poolOf). */
  pool: string;
  /** When GitHub was last asked about it (lost webhooks). */
  checkedAt: number | null;
  /** A failed job's reject runner message (rejectText). */
  rejectText: string | null;
}

export type RunnerKind = "job" | "reject";
export type RunnerLocation = "computer" | "overflow";
/**
 * - `starting`: being minted and placed; counted, not yet removable.
 * - `pending`: registered with GitHub and placed; booting, or online and idle. No job yet.
 * - `busy`: GitHub started a job on it (`jobId`, when we know which).
 * - `gone`: removed, or its job ended; its slot is free. An overflow runner's ref stays until metered.
 */
export type RunnerState = "starting" | "pending" | "busy" | "gone";

export interface CiRunner {
  id: number;
  name: string;
  githubId: number | null;
  kind: RunnerKind;
  location: RunnerLocation;
  /** oc-ci's key for its clone (computer runners). */
  slotKey: string | null;
  overflowRef: string | null;
  org: string;
  installationId: string;
  pool: string;
  labels: string[];
  size: CalvinCiSize;
  /** Slot units on the computer: 0 for overflow and rejects. */
  units: number;
  state: RunnerState;
  jobId: number | null;
  /** A reject runner's job: whose failure it carries. */
  rejectFor: number | null;
  createdAt: number;
  /** When it was handed to the computer or its cloud runner started: its start clock (RUNNER_START_MS). */
  placedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  checkedAt: number | null;
  reason: string | null;
  /** An overflow runner launched free (the computer was preparing its first golden): never metered. */
  free: boolean;
}

interface CiRunnerRow {
  [key: string]: SqlStorageValue;
  id: number;
  name: string;
  github_id: number | null;
  kind: string;
  location: string;
  slot_key: string | null;
  overflow_ref: string | null;
  org: string;
  installation_id: string;
  pool: string;
  labels: string;
  size: string;
  units: number;
  state: string;
  job_id: number | null;
  reject_for: number | null;
  created_at: number;
  placed_at: number | null;
  started_at: number | null;
  ended_at: number | null;
  checked_at: number | null;
  reason: string | null;
  free: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  job_id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  installation_id TEXT NOT NULL,
  org TEXT,
  repository TEXT NOT NULL,
  private_repo INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  labels TEXT NOT NULL,
  size TEXT NOT NULL,
  units INTEGER NOT NULL,
  state TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  runner_id INTEGER,
  runner_name TEXT,
  assigned_at INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  reason TEXT,
  workflow TEXT,
  job_name TEXT,
  url TEXT,
  conclusion TEXT,
  fail_code TEXT,
  ran_on TEXT,
  overflow_ref TEXT,
  overflow_attempt INTEGER
);
CREATE INDEX IF NOT EXISTS jobs_state ON jobs (state, queued_at);
CREATE TABLE IF NOT EXISTS runners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  github_id INTEGER,
  kind TEXT NOT NULL,
  location TEXT NOT NULL,
  slot_key TEXT,
  overflow_ref TEXT,
  org TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  pool TEXT NOT NULL,
  labels TEXT NOT NULL,
  size TEXT NOT NULL,
  units INTEGER NOT NULL,
  state TEXT NOT NULL,
  job_id INTEGER,
  reject_for INTEGER,
  created_at INTEGER NOT NULL,
  placed_at INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  checked_at INTEGER,
  reason TEXT,
  free INTEGER
);
CREATE INDEX IF NOT EXISTS runners_state ON runners (state, pool);
CREATE INDEX IF NOT EXISTS runners_github ON runners (github_id);
CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** Rows kept after a job ends, and deliveries remembered (GitHub redelivers within days, by hand). */
export const KEEP_MS = 7 * 24 * 60 * 60_000;

/** A job's runner pool: its organization and its labels, as GitHub matches them (case-insensitive, any order). */
export function poolOf(org: string | null, labels: string[]): string {
  return JSON.stringify([org ?? "", ...[...new Set(labels.map((l) => l.toLowerCase()))].sort()]);
}

const num = (v: SqlStorageValue | undefined) => (v === null || v === undefined ? null : Number(v));

const fromRow = (r: CiJobRow): CiJob => {
  const labels = JSON.parse(r.labels) as string[];
  return {
    jobId: Number(r.job_id),
    runId: Number(r.run_id),
    installationId: r.installation_id,
    org: r.org,
    repository: r.repository,
    privateRepository: Number(r.private_repo) === 1,
    headSha: r.head_sha,
    labels,
    size: r.size as CalvinCiSize,
    units: Number(r.units),
    state: r.state as CiJobState,
    queuedAt: Number(r.queued_at),
    deadline: Number(r.deadline),
    runnerId: num(r.runner_id),
    runnerName: r.runner_name,
    assignedAt: num(r.assigned_at),
    startedAt: num(r.started_at),
    endedAt: num(r.ended_at),
    reason: r.reason,
    workflow: r.workflow,
    jobName: r.job_name,
    url: r.url,
    conclusion: r.conclusion,
    failCode: r.fail_code,
    ranOn: r.ran_on,
    pool: r.pool ?? poolOf(r.org, labels),
    checkedAt: num(r.checked_at),
    rejectText: r.reject_text ?? null,
  };
};

const runnerFromRow = (r: CiRunnerRow): CiRunner => ({
  id: Number(r.id),
  name: r.name,
  githubId: num(r.github_id),
  kind: r.kind as RunnerKind,
  location: r.location as RunnerLocation,
  slotKey: r.slot_key,
  overflowRef: r.overflow_ref,
  org: r.org,
  installationId: r.installation_id,
  pool: r.pool,
  labels: JSON.parse(r.labels) as string[],
  size: r.size as CalvinCiSize,
  units: Number(r.units),
  state: r.state as RunnerState,
  jobId: num(r.job_id),
  rejectFor: num(r.reject_for),
  createdAt: Number(r.created_at),
  placedAt: num(r.placed_at),
  startedAt: num(r.started_at),
  endedAt: num(r.ended_at),
  checkedAt: num(r.checked_at),
  reason: r.reason,
  free: Number(r.free ?? 0) === 1,
});

export type NewCiJob = Omit<
  CiJob,
  "state" | "runnerId" | "runnerName" | "assignedAt" | "startedAt" | "endedAt" | "reason" | "conclusion" | "failCode" | "ranOn" | "pool" | "checkedAt" | "rejectText"
>;
/** The fields a transition may set. */
export type CiJobPatch = Partial<
  Pick<
    CiJob,
    "state" | "runnerId" | "runnerName" | "assignedAt" | "startedAt" | "endedAt" | "reason" | "units" | "size" | "deadline" | "conclusion" | "failCode" | "ranOn" | "checkedAt" | "rejectText"
  >
>;

const COLUMNS: Record<keyof CiJobPatch, string> = {
  state: "state",
  runnerId: "runner_id",
  runnerName: "runner_name",
  assignedAt: "assigned_at",
  startedAt: "started_at",
  endedAt: "ended_at",
  reason: "reason",
  units: "units",
  size: "size",
  deadline: "deadline",
  conclusion: "conclusion",
  failCode: "fail_code",
  ranOn: "ran_on",
  checkedAt: "checked_at",
  rejectText: "reject_text",
};

export type NewCiRunner = Pick<CiRunner, "name" | "kind" | "location" | "org" | "installationId" | "pool" | "labels" | "size" | "units" | "createdAt"> &
  Partial<Pick<CiRunner, "slotKey" | "rejectFor" | "githubId" | "overflowRef" | "state" | "jobId" | "placedAt" | "startedAt" | "endedAt" | "free">>;
export type CiRunnerPatch = Partial<Pick<CiRunner, "githubId" | "overflowRef" | "state" | "jobId" | "placedAt" | "startedAt" | "endedAt" | "checkedAt" | "reason" | "units">>;

const RUNNER_COLUMNS: Record<keyof CiRunnerPatch, string> = {
  githubId: "github_id",
  overflowRef: "overflow_ref",
  state: "state",
  jobId: "job_id",
  placedAt: "placed_at",
  startedAt: "started_at",
  endedAt: "ended_at",
  checkedAt: "checked_at",
  reason: "reason",
  units: "units",
};

export class CiJobStore {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(SCHEMA);
    // Queues created before overflow (work 168 PR 4) lack its columns; before the autoscaler, the pool's and the checks'.
    const columns = sql.exec<{ name: string }>("PRAGMA table_info(jobs)").toArray().map((c) => c.name);
    for (const [column, type] of [
      ["overflow_ref", "TEXT"],
      ["overflow_attempt", "INTEGER"],
      ["pool", "TEXT"],
      ["checked_at", "INTEGER"],
      ["reject_text", "TEXT"],
    ] as const) {
      if (!columns.includes(column)) sql.exec(`ALTER TABLE jobs ADD COLUMN ${column} ${type}`);
    }
    // Before free warm-up overflow, runners had no `free`.
    const runnerColumns = sql.exec<{ name: string }>("PRAGMA table_info(runners)").toArray().map((c) => c.name);
    if (!runnerColumns.includes("free")) sql.exec("ALTER TABLE runners ADD COLUMN free INTEGER");
    // Runner ids were unique among jobs while a job held its runner; a job now names only the runner it ran on.
    sql.exec("DROP INDEX IF EXISTS jobs_runner");
    // Before #1452 an overflow launch set started_at with assigned_at: such a job had not started.
    if (this.setting("overflow_launch_start_cleared") === undefined) {
      sql.exec("UPDATE jobs SET started_at = NULL WHERE state = 'overflow' AND started_at IS NOT NULL AND started_at = assigned_at");
      this.put("overflow_launch_start_cleared", "1");
    }
    if (this.setting("autoscaler_runners") === undefined) {
      this.migrateHeldRunners();
      this.put("autoscaler_runners", "1");
    }
  }

  /**
   * Rows from the router that bound runners to jobs: each runner a job holds becomes a runner row (so
   * none leaks, and an overflow runner is still ended and metered), and a job not started waits again.
   */
  private migrateHeldRunners(): void {
    const now = Date.now();
    const rows = this.sql
      .exec<CiJobRow>("SELECT * FROM jobs WHERE state IN ('assigned', 'running', 'overflow', 'rejecting') OR overflow_ref IS NOT NULL")
      .toArray();
    for (const r of rows) {
      const job = fromRow(r);
      const started = job.startedAt !== null;
      const wanted = job.runnerName ?? `legacy-${String(job.runnerId ?? job.jobId)}`;
      const name = this.runnerNamed(wanted) ? `${wanted}-${String(job.jobId)}` : wanted;
      const base = {
        name,
        githubId: job.runnerId,
        org: job.org ?? "",
        installationId: job.installationId,
        pool: job.pool,
        labels: job.labels,
        size: job.size,
        createdAt: job.assignedAt ?? job.queuedAt,
        placedAt: job.assignedAt ?? job.queuedAt,
      };
      if (r.state === "assigned" && job.runnerId !== null) {
        this.insertRunner({ ...base, kind: "job", location: "computer", slotKey: String(job.jobId), units: job.units, state: "pending" });
        this.update(job.jobId, { state: "queued", runnerId: null, runnerName: null, assignedAt: null });
      } else if (r.state === "assigned") {
        this.update(job.jobId, { state: "queued", runnerName: null, assignedAt: null });
      } else if (r.state === "running") {
        this.insertRunner({ ...base, kind: "job", location: "computer", slotKey: String(job.jobId), units: job.units, state: "busy", jobId: job.jobId, startedAt: job.startedAt });
      } else if (r.state === "overflow") {
        const live = job.runnerId !== null || r.overflow_ref !== null;
        if (live) {
          this.insertRunner({
            ...base,
            kind: "job",
            location: "overflow",
            units: 0,
            overflowRef: r.overflow_ref,
            state: job.runnerId === null ? "gone" : started ? "busy" : "pending",
            jobId: started || job.runnerId === null ? job.jobId : null,
            startedAt: job.startedAt,
            ...(job.runnerId === null ? { endedAt: now } : {}),
          });
        }
        this.update(job.jobId, started ? { state: "running", ranOn: "overflow" } : { state: "queued", runnerId: null, runnerName: null, assignedAt: null, ranOn: null });
      } else if (r.state === "rejecting" && job.runnerId !== null) {
        this.insertRunner({ ...base, kind: "reject", location: "computer", slotKey: String(job.jobId), units: 0, state: "pending", rejectFor: job.jobId });
        // Its reject runner exists: it asks for no other.
        this.update(job.jobId, { startedAt: job.startedAt ?? job.assignedAt ?? now });
      } else if (r.overflow_ref !== null) {
        // Ended, its cloud runner not yet metered: metered under it, as before.
        this.insertRunner({ ...base, name: `${name}-ended-${String(job.jobId)}`, kind: "job", location: "overflow", units: 0, overflowRef: r.overflow_ref, state: "gone", jobId: job.jobId, endedAt: job.endedAt ?? now });
      }
    }
    this.sql.exec("UPDATE jobs SET overflow_ref = NULL WHERE overflow_ref IS NOT NULL");
  }

  /** False when the delivery was taken before. */
  takeDelivery(id: string, now: number): boolean {
    if (!id) return true;
    if (this.sql.exec("SELECT 1 FROM deliveries WHERE id = ?", id).toArray().length) return false;
    this.sql.exec("INSERT INTO deliveries (id, at) VALUES (?, ?)", id, now);
    return true;
  }

  /** False when the job is known already. */
  insert(job: NewCiJob): boolean {
    if (this.get(job.jobId)) return false;
    this.sql.exec(
      `INSERT INTO jobs (job_id, run_id, installation_id, org, repository, private_repo, head_sha, labels, size, units, state, queued_at, deadline, workflow, job_name, url, pool)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
      job.jobId,
      job.runId,
      job.installationId,
      job.org,
      job.repository,
      job.privateRepository ? 1 : 0,
      job.headSha,
      JSON.stringify(job.labels),
      job.size,
      job.units,
      job.queuedAt,
      job.deadline,
      job.workflow,
      job.jobName,
      job.url,
      poolOf(job.org, job.labels),
    );
    return true;
  }

  get(jobId: number): CiJob | null {
    const row = this.sql.exec<CiJobRow>("SELECT * FROM jobs WHERE job_id = ?", jobId).toArray()[0];
    return row ? fromRow(row) : null;
  }

  inState(...states: CiJobState[]): CiJob[] {
    return this.sql
      .exec<CiJobRow>(`SELECT * FROM jobs WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY queued_at, job_id`, ...states)
      .toArray()
      .map(fromRow);
  }

  update(jobId: number, patch: CiJobPatch): void {
    const keys = Object.keys(patch) as (keyof CiJobPatch)[];
    if (!keys.length) return;
    this.sql.exec(`UPDATE jobs SET ${keys.map((k) => `${COLUMNS[k]} = ?`).join(", ")} WHERE job_id = ?`, ...keys.map((k) => patch[k] ?? null), jobId);
  }

  /** The newest jobs, as the dashboard shows them. */
  recent(now: number, limit = 50): CiJobView[] {
    return this.sql
      .exec<CiJobRow>("SELECT * FROM jobs ORDER BY queued_at DESC, job_id DESC LIMIT ?", limit)
      .toArray()
      .map((r) => jobView(fromRow(r), now));
  }

  count(...states: CiJobState[]): number {
    const row = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE state IN (${states.map(() => "?").join(", ")})`, ...states).toArray()[0];
    return Number(row?.n ?? 0);
  }

  // ------------------------------------------------------------------ runners

  insertRunner(r: NewCiRunner): CiRunner {
    this.sql.exec(
      `INSERT INTO runners (name, github_id, kind, location, slot_key, overflow_ref, org, installation_id, pool, labels, size, units, state, job_id, reject_for, created_at, placed_at, started_at, ended_at, free)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      r.name,
      r.githubId ?? null,
      r.kind,
      r.location,
      r.slotKey ?? null,
      r.overflowRef ?? null,
      r.org,
      r.installationId,
      r.pool,
      JSON.stringify(r.labels),
      r.size,
      r.units,
      r.state ?? "starting",
      r.jobId ?? null,
      r.rejectFor ?? null,
      r.createdAt,
      r.placedAt ?? null,
      r.startedAt ?? null,
      r.endedAt ?? null,
      r.free ? 1 : 0,
    );
    return this.runnerNamed(r.name)!;
  }

  runner(id: number): CiRunner | null {
    const row = this.sql.exec<CiRunnerRow>("SELECT * FROM runners WHERE id = ?", id).toArray()[0];
    return row ? runnerFromRow(row) : null;
  }

  runnerNamed(name: string): CiRunner | null {
    const row = this.sql.exec<CiRunnerRow>("SELECT * FROM runners WHERE name = ?", name).toArray()[0];
    return row ? runnerFromRow(row) : null;
  }

  runnerByGitHubId(githubId: number): CiRunner | null {
    const row = this.sql.exec<CiRunnerRow>("SELECT * FROM runners WHERE github_id = ? ORDER BY id DESC", githubId).toArray()[0];
    return row ? runnerFromRow(row) : null;
  }

  /** The runner GitHub started the job on, when it is ours. */
  runnerOfJob(jobId: number): CiRunner | null {
    const row = this.sql.exec<CiRunnerRow>("SELECT * FROM runners WHERE job_id = ? ORDER BY id DESC", jobId).toArray()[0];
    return row ? runnerFromRow(row) : null;
  }

  runnersIn(...states: RunnerState[]): CiRunner[] {
    return this.sql
      .exec<CiRunnerRow>(`SELECT * FROM runners WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY created_at, id`, ...states)
      .toArray()
      .map(runnerFromRow);
  }

  /** Overflow runners not yet ended and metered, live or not. */
  runnersWithOverflow(): CiRunner[] {
    return this.sql.exec<CiRunnerRow>("SELECT * FROM runners WHERE overflow_ref IS NOT NULL ORDER BY id").toArray().map(runnerFromRow);
  }

  updateRunner(id: number, patch: CiRunnerPatch, onlyIn?: RunnerState[]): boolean {
    const keys = Object.keys(patch) as (keyof CiRunnerPatch)[];
    if (!keys.length) return false;
    const guard = onlyIn?.length ? ` AND state IN (${onlyIn.map(() => "?").join(", ")})` : "";
    const cursor = this.sql.exec(
      `UPDATE runners SET ${keys.map((k) => `${RUNNER_COLUMNS[k]} = ?`).join(", ")} WHERE id = ?${guard}`,
      ...keys.map((k) => patch[k] ?? null),
      id,
      ...(onlyIn ?? []),
    );
    return cursor.rowsWritten > 0;
  }

  /** Whether a job runner was ever placed on the computer (rows kept KEEP_MS): its oc-ci had a golden. */
  placedOnComputer(): boolean {
    return this.sql.exec("SELECT 1 FROM runners WHERE location = 'computer' AND kind = 'job' AND placed_at IS NOT NULL LIMIT 1").toArray().length > 0;
  }

  /** Units held on the computer: its runners that are not gone, busy or not. */
  usedUnits(): number {
    const row = this.sql.exec<{ n: number | null }>("SELECT SUM(units) AS n FROM runners WHERE location = 'computer' AND state != 'gone'").toArray()[0];
    return Number(row?.n ?? 0);
  }

  /** Ended jobs, gone (and metered) runners and deliveries older than KEEP_MS go. */
  purge(now: number): void {
    this.sql.exec("DELETE FROM jobs WHERE state IN ('done', 'failed') AND COALESCE(ended_at, queued_at) < ?", now - KEEP_MS);
    this.sql.exec("DELETE FROM runners WHERE state = 'gone' AND overflow_ref IS NULL AND COALESCE(ended_at, created_at) < ?", now - KEEP_MS);
    this.sql.exec("DELETE FROM deliveries WHERE at < ?", now - KEEP_MS);
  }

  setting(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value;
  }

  put(key: string, value: string): void {
    this.sql.exec("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }
}
