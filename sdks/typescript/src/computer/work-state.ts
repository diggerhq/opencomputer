// What is derived and stored nowhere (design 025 section 8.3): the state of a piece of work, a
// session's part, and whether a session is finished with. A row and a digest must never disagree,
// so Org's digest and the client's views call the same functions. The SDK ships on its own, so it
// holds a copy of this file (sdks/typescript/src/computer/work-state.ts, written by
// `npm run mutations` there, and held to this one by a test there). So this file imports nothing,
// and it takes plain fields, not rows. Times are integer milliseconds, as Org stores them; a client
// parses a row's instants first.

export type WorkState = "ended" | "finished" | "yours" | "working" | "asleep" | "quiet" | "resting";

export interface WorkFacts {
  endedAt: number | null;
  finishedAt: number | null;
  /**
   * Open asks on this work addressed to the reader, not counting quiet ones, plus open harness asks
   * on its sessions that the reader may answer.
   */
  asksForMe: number;
  /** Any session of the work has a turn starting or running, or a subagent running. */
  running: boolean;
  /** `work.wait` is not null. */
  waiting: boolean;
  hearNextAt: number | null;
  now: number;
}

/** How long after the promised time, with no report, work is quiet. */
export const QUIET_GRACE_MS = 30 * 60_000;

/**
 * The state a row shows. The order is the rule: an earlier test wins, so an ask is never hidden by
 * activity (`yours` before `working`). Stopped is not a state: the product raises an ask, so the row
 * is `yours`.
 */
export function workState(f: WorkFacts): WorkState {
  if (f.endedAt !== null) return "ended";
  if (f.finishedAt !== null) return "finished";
  if (f.asksForMe > 0) return "yours";
  if (f.running) return "working";
  if (f.waiting) return "asleep";
  if (f.hearNextAt !== null && f.hearNextAt + QUIET_GRACE_MS <= f.now) return "quiet";
  return "resting";
}

/** A session's part. It is read from what points at the session, never stored, and fixed for its life. */
export type Part = "area" | "work" | "helper";

export interface PartFacts {
  /** An `area.session_id` is this session. */
  areaSession: boolean;
  /** A `work.session_id` is this session. */
  workSession: boolean;
}

/** `area` if an area points at it; `work` if a piece of work does; otherwise `helper`. */
export function partOf(f: PartFacts): Part {
  if (f.areaSession) return "area";
  if (f.workSession) return "work";
  return "helper";
}

/** A time as either side holds it: milliseconds in Org, an instant on a row. Only tested against null here. */
type At = number | string | null;

/** A helper is open while `closed_at` is null. The limits on helpers count open helpers. */
export function helperOpen(closedAt: At): boolean {
  return closedAt === null;
}

export interface ArchivedFacts {
  part: Part;
  /** `ended_at` of the session's work; null for an area's session. */
  workEndedAt: At;
  /** The session's own `closed_at`. */
  closedAt: At;
  /** `archived_at` of the area whose session this is; null for any other part. */
  areaArchivedAt: At;
}

/** `archived` in the public sessions API: a work's session whose work has ended, a closed helper, an archived area's session. */
export function sessionArchived(f: ArchivedFacts): boolean {
  if (f.part === "work") return f.workEndedAt !== null;
  if (f.part === "helper") return !helperOpen(f.closedAt);
  return f.areaArchivedAt !== null;
}
