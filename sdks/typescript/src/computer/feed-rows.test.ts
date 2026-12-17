import { describe, expect, it } from "vitest";
import { ROW_KINDS } from "./feed-rows.js";
import type { AreaRow, AskRow, NotesRow, OpRow, ResultRow, Row, RowOf, SeenRow, SessionRow, WorkRow } from "./feed-rows.js";
import { workIdOf } from "./ids.js";
import { workState } from "./work-state.js";

// The rows of areas and work as design 025 section 8.5 gives them. The literals are the test: each
// is typed with no cast, so a field renamed, dropped or retyped stops the typecheck.

const area: AreaRow = {
  kind: "area",
  id: "ar_0123456789abcdef",
  version: 1,
  owner: "usr_me",
  name: "General",
  heldTo: null,
  instructions: "",
  nameBy: null,
  heldBy: null,
  sessionId: null,
  isDefault: true,
  archivedAt: null,
  createdAt: "2026-12-17T09:00:00.000Z",
};

const work: WorkRow = {
  kind: "work",
  id: workIdOf("cs_0123456789abcdef"),
  version: 2,
  areaId: area.id,
  placedBy: null,
  sessionId: "cs_0123456789abcdef",
  title: "Dedupe the contacts",
  titleBy: "agent:cs_0123456789abcdef",
  aim: "One row per person",
  stands: "4 pairs flagged",
  next: "Merge them once approved",
  hearNextAt: "2026-12-17T12:00:00.000Z",
  waitAt: "2026-12-24T12:00:00.000Z",
  wait: { line: "the merge is approved", on: { ask: "ask_0123456789abcdef" } },
  measureDone: 2,
  measureOf: 5,
  phase: "doing",
  stateAt: "2026-12-17T10:00:00.000Z",
  finishedAt: null,
  finishLine: null,
  finishResult: null,
  endedAt: null,
  endedAs: null,
  keep: false,
  lapsedAt: null,
  position: 0,
  createdAt: "2026-12-17T09:30:00.000Z",
  createdBy: "user:usr_me",
};

const ask: AskRow = {
  kind: "ask",
  id: "ask_0123456789abcdef",
  version: 3,
  workId: work.id,
  areaId: null,
  sessionId: work.sessionId,
  forMember: "usr_me",
  by: "agent:cs_0123456789abcdef",
  source: "agent",
  type: "choose",
  cause: null,
  line: "Merge the 4 flagged pairs?",
  why: "The export waits on it",
  options: [
    { id: "merge", label: "Merge", undoable: true },
    { id: "drop", label: "Drop the work", detail: "Nothing is merged", apply: { name: "work.end", args: { workId: work.id, as: "dropped" } } },
  ],
  accepts: null,
  look: null,
  recommend: "merge",
  ifLeft: { at: "2026-12-18T12:00:00.000Z", choice: "merge" },
  dueAt: "2026-12-18T12:00:00.000Z",
  quiet: false,
  state: "open",
  answer: null,
  answeredBy: null,
  voidReason: null,
  openedAt: "2026-12-17T10:00:00.000Z",
  closedAt: null,
};

const seen: SeenRow = { kind: "seen", id: `usr_me:${work.id}`, version: 4, member: "usr_me", subject: work.id, at: "2026-12-17T11:00:00.000Z", prevAt: null };
const notes: NotesRow = { kind: "notes", id: area.id, version: 5, areaId: area.id, rev: 1, text: "Sam owns the export.", spans: [{ from: 0, to: 1, by: "user:usr_me" }] };

describe("the rows of areas and work", () => {
  it("are feed rows, each of a kind the feed lists once", () => {
    const rows: Row[] = [area, work, ask, seen, notes];
    for (const row of rows) expect(ROW_KINDS).toContain(row.kind);
    expect(new Set(ROW_KINDS).size).toBe(ROW_KINDS.length);
    const picked: RowOf<"work"> = work;
    expect(picked.sessionId).toBe("cs_0123456789abcdef");
  });

  it("keep the rows of tracks and threads beside them until the cutover", () => {
    for (const kind of ["session", "place", "track", "result", "proposal", "doc", "read", "pref", "machine", "op"]) expect(ROW_KINDS).toContain(kind);
  });

  it("carry times as instants, which a view parses for workState", () => {
    const at = (t: string | null) => (t === null ? null : Date.parse(t));
    const facts = { endedAt: at(work.endedAt), finishedAt: at(work.finishedAt), running: false, waiting: work.wait !== null, hearNextAt: at(work.hearNextAt) };
    const now = Date.parse("2026-12-17T13:00:00.000Z");
    expect(workState({ ...facts, asksForMe: ask.state === "open" && !ask.quiet ? 1 : 0, now })).toBe("yours");
    expect(workState({ ...facts, asksForMe: 0, now })).toBe("asleep");
    expect(workState({ ...facts, asksForMe: 0, waiting: false, now })).toBe("quiet");
  });

  it("add fields to the kept rows", () => {
    const session: Pick<SessionRow, "workId" | "parentSession" | "closedAt" | "part" | "lastExchange"> = {
      workId: work.id,
      parentSession: null,
      closedAt: null,
      part: "work",
      lastExchange: { turnId: "tn_0123456789ab", input: "dedupe the contacts", by: "user:usr_me", reply: "On it.", state: "replied" },
    };
    const result: Pick<ResultRow, "createdAt"> = { createdAt: "2026-12-17T10:30:00.000Z" };
    const op: Pick<OpRow, "workId" | "areaId" | "cause" | "causeAsk" | "why" | "unasked"> = {
      workId: work.id,
      areaId: area.id,
      cause: { session: work.sessionId, turn: "tn_0123456789ab" },
      causeAsk: null,
      why: "It was a duplicate of the export work",
      unasked: true,
    };
    expect(session.part).toBe("work");
    expect(result.createdAt).not.toBeNull();
    expect(op.unasked).toBe(true);
  });
});
