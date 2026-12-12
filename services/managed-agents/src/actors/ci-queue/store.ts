// The CI queue's SQLite (work 168 PR 4): its jobs, keyed by GitHub's job id, and the webhook
// deliveries it took. One CiQueue per organization, so every row is that organization's.
//
// Invariants:
// - One row per GitHub job: a redelivered `queued` finds its row and changes nothing.
// - A job's `units` count against the computer only while it is `assigned` or `running`.
// - A runner id belongs to at most one job (`runner_id` is unique among jobs that hold one).
// - No secret is stored: a JIT config is passed to the computer and dropped.
// - An overflow job keeps its overflow runner's ref (`overflow_ref`) until overflow has metered it; while
//   it is kept, the job counts against the organization's overflow cap.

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
  /** Its overflow runner, until overflow has ended and metered it. */
  overflowRef: string | null;
  /** Overflow launches given away to other jobs (runner swaps): the next launch's attempt. */
  overflowAttempt: number;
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
CREATE UNIQUE INDEX IF NOT EXISTS jobs_runner ON jobs (runner_id) WHERE runner_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** Rows kept after a job ends, and deliveries remembered (GitHub redelivers within days, by hand). */
export const KEEP_MS = 7 * 24 * 60 * 60_000;

const fromRow = (r: CiJobRow): CiJob => ({
  jobId: Number(r.job_id),
  runId: Number(r.run_id),
  installationId: r.installation_id,
  org: r.org,
  repository: r.repository,
  privateRepository: Number(r.private_repo) === 1,
  headSha: r.head_sha,
  labels: JSON.parse(r.labels) as string[],
  size: r.size as CalvinCiSize,
  units: Number(r.units),
  state: r.state as CiJobState,
  queuedAt: Number(r.queued_at),
  deadline: Number(r.deadline),
  runnerId: r.runner_id === null ? null : Number(r.runner_id),
  runnerName: r.runner_name,
  assignedAt: r.assigned_at === null ? null : Number(r.assigned_at),
  startedAt: r.started_at === null ? null : Number(r.started_at),
  endedAt: r.ended_at === null ? null : Number(r.ended_at),
  reason: r.reason,
  workflow: r.workflow,
  jobName: r.job_name,
  url: r.url,
  conclusion: r.conclusion,
  failCode: r.fail_code,
  ranOn: r.ran_on,
  overflowRef: r.overflow_ref ?? null,
  overflowAttempt: Number(r.overflow_attempt ?? 0),
});

export type NewCiJob = Omit<
  CiJob,
  "state" | "runnerId" | "runnerName" | "assignedAt" | "startedAt" | "endedAt" | "reason" | "conclusion" | "failCode" | "ranOn" | "overflowRef" | "overflowAttempt"
>;
/** The fields a transition may set. */
export type CiJobPatch = Partial<
  Pick<
    CiJob,
    "state" | "runnerId" | "runnerName" | "assignedAt" | "startedAt" | "endedAt" | "reason" | "units" | "size" | "deadline" | "conclusion" | "failCode" | "ranOn" | "overflowRef" | "overflowAttempt"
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
  overflowRef: "overflow_ref",
  overflowAttempt: "overflow_attempt",
};

export class CiJobStore {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(SCHEMA);
    // Queues created before overflow (work 168 PR 4) lack its columns.
    const columns = sql.exec<{ name: string }>("PRAGMA table_info(jobs)").toArray().map((c) => c.name);
    if (!columns.includes("overflow_ref")) sql.exec("ALTER TABLE jobs ADD COLUMN overflow_ref TEXT");
    if (!columns.includes("overflow_attempt")) sql.exec("ALTER TABLE jobs ADD COLUMN overflow_attempt INTEGER");
    // Before #1452 an overflow launch set started_at with assigned_at, so the reaper never took back a cloud runner no
    // job started on (one that never came online, or one a runner swap handed on). A start is from in_progress now,
    // always after the launch: such rows are not started. A job that did start keeps its runner (GitHub will not
    // delete a busy one).
    if (this.setting("overflow_launch_start_cleared") === undefined) {
      sql.exec("UPDATE jobs SET started_at = NULL WHERE state = 'overflow' AND started_at IS NOT NULL AND started_at = assigned_at");
      this.put("overflow_launch_start_cleared", "1");
    }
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
      `INSERT INTO jobs (job_id, run_id, installation_id, org, repository, private_repo, head_sha, labels, size, units, state, queued_at, deadline, workflow, job_name, url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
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
    );
    return true;
  }

  get(jobId: number): CiJob | null {
    const row = this.sql.exec<CiJobRow>("SELECT * FROM jobs WHERE job_id = ?", jobId).toArray()[0];
    return row ? fromRow(row) : null;
  }

  byRunner(runnerId: number): CiJob | null {
    const row = this.sql.exec<CiJobRow>("SELECT * FROM jobs WHERE runner_id = ?", runnerId).toArray()[0];
    return row ? fromRow(row) : null;
  }

  inState(...states: CiJobState[]): CiJob[] {
    return this.sql
      .exec<CiJobRow>(`SELECT * FROM jobs WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY queued_at, job_id`, ...states)
      .toArray()
      .map(fromRow);
  }

  /** Jobs whose overflow runner is not yet ended and metered, running or not. */
  withOverflow(): CiJob[] {
    return this.sql.exec<CiJobRow>("SELECT * FROM jobs WHERE overflow_ref IS NOT NULL ORDER BY queued_at, job_id").toArray().map(fromRow);
  }

  /** Units held on the computer: assigned and running jobs. */
  usedUnits(): number {
    const row = this.sql.exec<{ n: number | null }>("SELECT SUM(units) AS n FROM jobs WHERE state IN ('assigned', 'running')").toArray()[0];
    return Number(row?.n ?? 0);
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

  /** Ended jobs and deliveries older than KEEP_MS go. */
  purge(now: number): void {
    this.sql.exec("DELETE FROM jobs WHERE state IN ('done', 'failed') AND COALESCE(ended_at, queued_at) < ?", now - KEEP_MS);
    this.sql.exec("DELETE FROM deliveries WHERE at < ?", now - KEEP_MS);
  }

  setting(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value;
  }

  put(key: string, value: string): void {
    this.sql.exec("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }
}
