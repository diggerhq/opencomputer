import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { Schedule, ScheduleRun } from "../src/api-objects/schedule.js";
import type { MutateReply, SummaryPub } from "../src/actors/org/contract.js";
import type { Summary } from "../src/actors/session-log/contract.js";
import { acceptSummary, feed, mutate } from "../src/actors/org/feed.js";
import { acceptPull, age } from "../src/actors/org/work.js";
import { RUN_MAX_MS, RUN_PENDING_MAX_MS, SCHEDULES_MAX } from "../src/actors/org/limits.js";
import { STEPS } from "../src/actors/org/schema.js";
import { listRuns, listSchedules } from "../src/actors/org/schedule-reads.js";
import { ownerGone, runAccepted } from "../src/actors/org/schedule-turns.js";
import { runSchedules } from "../src/actors/org/schedules.js";
import { seen } from "../src/actors/org/sessions.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { addHeld, hold, liftDue } from "../src/actors/org/unattended.js";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";

/** Schedules on threads (design 027), on a real Durable Object's storage, with a clock the test holds. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
const MIN = 60_000;
const HOUR = 60 * MIN;
// A Monday, ten to nine in the morning.
const START = Date.UTC(2027, 0, 4, 8, 50);
const NINE = START + 10 * MIN;
const iso = (ms: number): string => new Date(ms).toISOString();
const DAY_END = Date.UTC(2027, 0, 5);
const T = "cs_0000000000000001";

const base = { org: "org_t", admin: false, credential: { id: "c", expiresAt: null } };
const member = (subject: string): Principal => ({ ...base, subject, kind: "member", via: "app", scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"], audiences: ["org", `member:${subject}`] });
const agent = (session: string): Principal => ({ ...base, subject: session, session, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] });
const A = member("usr_a");

type Owed = { sessionId: string; id: string; kind: string; body: { input: string }; runId?: string };

/** One organization with thread T, and the few things its neighbours do to it. */
class World {
  now = START;
  private revision = 0;
  private seq = 0;
  constructor(readonly sql: Sql) {}

  thread(id: string): void {
    transact(this.sql, this.now, (tx) => tx.addSession({ id, owner: "usr_a", origin: { type: "app", client: null, slack: null }, machine: "org_t", createdBy: "user:usr_a", summary: emptySummary({}, "First words") }));
  }
  send(p: Principal, name: string, args: Record<string, unknown>): MutateReply {
    this.now += 1;
    return mutate(this.sql, this.now, p, { name, args }, `${name}:${JSON.stringify(args)}`);
  }
  ok<V>(p: Principal, name: string, args: Record<string, unknown>): V {
    const r = this.send(p, name, args);
    expect(r).not.toHaveProperty("error");
    return (r as { value: V }).value;
  }
  set(over: Record<string, unknown> = {}, p = A): Schedule {
    return this.ok<Schedule>(p, "schedule.set", { sid: T, when: { type: "cron", cron: "0 * * * *", timezone: "UTC" }, input: "Check the deploys", action: { type: "session" }, ...over });
  }
  /** The alarm, at `at`; what failed. */
  tick(at: number): unknown[] {
    this.now = at;
    const failed: unknown[] = [];
    runSchedules(this.sql, at, (_what, error) => failed.push(error));
    return failed;
  }
  schedule(id: string): Schedule {
    const r = listSchedules(this.sql, A, { session: T, status: ["active", "paused", "ended"] });
    return (r as unknown as { schedules: Schedule[] }).schedules.find((s) => s.id === id)!;
  }
  runs(id: string): ScheduleRun[] {
    return (listRuns(this.sql, A, T, id, {}) as unknown as { runs: ScheduleRun[] }).runs;
  }
  turns(): Owed[] {
    return this.sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'SessionLog.accept' ORDER BY n").map((r) => JSON.parse(r.body) as Owed);
  }
  taken(run: ScheduleRun): void {
    transact(this.sql, this.now, (tx) => runAccepted(tx, run.id, { ok: true } as never));
  }
  /** What a thread's log says of itself: `idle` unless told otherwise, and what happened in it. */
  reports(sessionId: string, summary: Partial<Summary> = {}, occurrences: SummaryPub["occurrences"] = []): void {
    this.revision += 1;
    this.now += 1;
    const pub: SummaryPub = { sessionId, revision: this.revision, summary: { ...emptySummary({}, null), revision: this.revision, lastSeq: this.seq, ...summary }, occurrences };
    expect(acceptSummary(this.sql, this.now, pub).accepted).toBe(true);
  }
  /** The run's turn ends, as its thread's log says. */
  end(run: ScheduleRun, kind = "completed", summary: Partial<Summary> = {}, said = 0): void {
    this.seq += 1;
    this.reports(run.started!.sessionId!, summary, [{ epoch: 1, seq: this.seq, kind: `turn.${kind}`, by: "platform", at: this.now + 1, cause: `run:${run.id}`, turnId: run.started!.turnId, said }]);
  }
  needs(): { what: string; options: string | null; state: string; id: string }[] {
    return this.sql.exec("SELECT id, what, options, state FROM need WHERE session_id = ? AND state = 'open'", T);
  }
  session(id: string): Record<string, unknown> {
    return this.sql.exec<Record<string, unknown>>("SELECT * FROM session WHERE id = ?", id)[0]!;
  }
}

let n = 0;
async function world(fn: (w: World) => void): Promise<void> {
  n += 1;
  await runInDurableObject(ORGS.getByName(`schedules-${n}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, STEPS);
    sql.exec("UPDATE meta SET org = 'org_t'");
    const w = new World(sql);
    w.thread(T);
    try {
      fn(w);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}
/** What a harness asks for, as its thread's log says it. */
const ask = (w: World, status: "open" | "answered" = "open") => ({ asks: [{ id: "ask_1", status, kind: "secret", createdAt: new Date(w.now).toISOString() }] }) as unknown as Partial<Summary>;
const reason = (r: MutateReply) => (r as { error?: { reason?: string; code: string } }).error?.reason;

describe("one run for one slot", () => {
  it("starts one, whatever fires twice, and moves on from the slot it took", () =>
    world((w) => {
      w.ok(agent(T), "page.set", { sid: T, summary: "Watching the deploys." });
      const s = w.set();
      expect(s).toMatchObject({ status: "active", nextAt: iso(NINE) });
      w.tick(NINE - 1);
      expect(w.runs(s.id)).toEqual([]);
      expect(w.tick(NINE + 5)).toEqual([]);
      w.tick(NINE + 5);
      // As if the alarm had run on state from before the claim.
      w.sql.exec("UPDATE schedule SET next_at = ? WHERE id = ?", NINE, s.id);
      expect(w.tick(NINE + 6)).toEqual([]);
      const runs = w.runs(s.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: "pending", scheduledAt: iso(NINE), manual: false });
      expect(w.turns()).toHaveLength(1);
      expect(w.turns()[0]).toMatchObject({ sessionId: runs[0]!.started!.sessionId, id: runs[0]!.started!.turnId, runId: runs[0]!.id });
      expect(w.turns()[0]!.body.input).toMatch(/^Check the deploys\n\n<platform-notice>\n[^]*\nWatching the deploys\.\n[^]*<\/platform-notice>$/);
      expect(w.session(runs[0]!.started!.sessionId!)).toMatchObject({ parent_session: T, run_of: runs[0]!.id, owner: "usr_a" });
      expect(w.schedule(s.id).nextAt).toBe(new Date(NINE + HOUR).toISOString());
    }));

  it("runs the latest of the slots it was down for, and records the others as missed", () =>
    world((w) => {
      const s = w.set();
      w.tick(NINE + 3 * HOUR + MIN);
      expect(w.runs(s.id).map((r) => r.status).sort()).toEqual(["missed", "missed", "missed", "pending"]);
      expect(w.runs(s.id).find((r) => r.status === "pending")!.scheduledAt).toBe(new Date(NINE + 3 * HOUR).toISOString());
      expect(w.turns()).toHaveLength(1);
    }));

  it("records every slot it was down for, however many", () =>
    world((w) => {
      const s = w.set();
      w.tick(NINE + 70 * HOUR);
      expect(w.sql.exec("SELECT id FROM schedule_run WHERE schedule_id = ? AND status = 'missed'", s.id)).toHaveLength(70);
    }));

  it("skips a slot while the last run is under way", () =>
    world((w) => {
      const s = w.set();
      w.tick(NINE);
      w.taken(w.runs(s.id)[0]!);
      w.tick(NINE + HOUR);
      expect(w.runs(s.id).map((r) => r.status).sort()).toEqual(["running", "skipped"]);
      expect(w.schedule(s.id).lastRun!.status).toBe("running");
    }));

  it("runs once at a time, and has then ended", () =>
    world((w) => {
      const s = w.set({ when: { type: "at", at: iso(NINE) }, action: { type: "turn" } });
      w.tick(NINE);
      w.tick(NINE + MIN);
      expect(w.schedule(s.id)).toMatchObject({ status: "ended", statusReason: "fired", nextAt: null });
      expect(w.turns().map((t) => t.sessionId)).toEqual([T]);
    }));

  it("runs its one time even beside a run a person asked for", () =>
    world((w) => {
      const s = w.set({ when: { type: "at", at: iso(NINE) } });
      w.taken(w.ok<ScheduleRun>(A, "schedule.fire", { sid: T, scheduleId: s.id }));
      w.tick(NINE);
      expect(w.runs(s.id).map((r) => [r.manual, r.status]).sort()).toEqual([[false, "pending"], [true, "running"]]);
      expect(w.schedule(s.id)).toMatchObject({ status: "ended", statusReason: "fired" });
    }));
});

describe("a pull request's event", () => {
  const URL = "https://github.com/acme/app/pull/7";
  const RES = "res_0000000000000007";
  const pull = (w: World, state: "open" | "merged" | "closed") => {
    w.now += 1;
    acceptPull(w.sql, w.now, { url: URL, state, checks: null, title: "Fix", at: w.now, head: "a".repeat(40), draft: false, base: "main", sha: null });
  };
  const waits = (w: World, event: string) => w.set({ when: { type: "event", event, resultId: RES }, action: { type: "turn" } });
  const withPull = (fn: (w: World) => void) =>
    world((w) => {
      w.ok(agent(T), "result.add", { resultId: RES, sid: T, kind: "pr", ref: URL, title: "Fix" });
      pull(w, "open");
      fn(w);
    });

  it("runs once for a merge made in the app, which its webhook then repeats, and the merge itself is not what the run raised", () =>
    withPull((w) => {
      const s = waits(w, "pull_request.merged");
      w.now += 1;
      const merge = { number: 7, base: "main", head: "a".repeat(40), method: "squash" as const, sha: "b".repeat(40), branchDeleted: false };
      expect(mutate(w.sql, w.now, A, { name: "result.merge", args: { resultId: RES }, merge }, "merge")).not.toHaveProperty("error");
      pull(w, "merged");
      expect(w.runs(s.id)).toHaveLength(1);
      expect(w.schedule(s.id)).toMatchObject({ status: "ended", statusReason: "fired" });
      w.taken(w.runs(s.id)[0]!);
      w.end(w.runs(s.id)[0]!);
      expect(w.runs(s.id)[0]).toMatchObject({ status: "quiet" });
    }));

  it("does not end a bot when its pull request merges, as it does another thread (design 028 5.7)", () =>
    withPull((w) => {
      w.ok(A, "thread.bot", { sid: T, bot: true });
      pull(w, "merged");
      expect(w.session(T).done_at).toBeNull();
      pull(w, "open");
      w.ok(A, "thread.bot", { sid: T, bot: false });
      pull(w, "merged");
      expect(w.session(T).done_at).not.toBeNull();
    }));

  it("ends without a run when it can no longer come, or came while the schedule was paused", () =>
    withPull((w) => {
      // Another still open, so that the merge does not make the thread Done.
      w.ok(agent(T), "result.add", { resultId: "res_0000000000000008", sid: T, kind: "pr", ref: "https://github.com/acme/app/pull/8", title: "Next" });
      const closed = waits(w, "pull_request.closed");
      const paused = waits(w, "pull_request.merged");
      w.ok(A, "schedule.change", { sid: T, scheduleId: paused.id, status: "paused" });
      pull(w, "merged");
      expect(w.schedule(closed.id)).toMatchObject({ status: "ended", statusReason: "passed" });
      w.ok(A, "schedule.change", { sid: T, scheduleId: paused.id, status: "active" });
      expect(w.schedule(paused.id)).toMatchObject({ status: "ended", statusReason: "passed" });
      expect(w.turns()).toEqual([]);
    }));
});

describe("quiet, or reported", () => {
  /** A run under way, of a schedule of threads or of turns. */
  const running = (w: World, type = "session") => {
    const s = w.set({ action: { type } });
    w.tick(NINE);
    const run = w.runs(s.id)[0]!;
    w.taken(run);
    w.now += MIN;
    return { s, run, at: run.started!.sessionId! };
  };

  it("closes the thread of a run that raised nothing, and says nothing", () =>
    world((w) => {
      const { s, run, at } = running(w);
      w.end(run);
      expect(w.runs(s.id)[0]).toMatchObject({ status: "quiet" });
      expect(w.session(at).done_at).not.toBeNull();
      expect(w.needs()).toEqual([]);
    }));

  it("leaves it open when it was made a bot meanwhile", () =>
    world((w) => {
      const { s, run, at } = running(w);
      w.ok(A, "thread.place", { sid: at, parent: null });
      w.ok(A, "thread.bot", { sid: at, bot: true });
      w.end(run);
      expect(w.runs(s.id)[0]).toMatchObject({ status: "quiet" });
      expect(w.session(at).done_at).toBeNull();
    }));

  it("is a bot's to end when it raised something, as the thread of its schedule", () =>
    world((w) => {
      w.ok(A, "thread.bot", { sid: T, bot: true });
      const { run, at } = running(w);
      w.ok(agent(at), "thread.ready", { sid: at, what: "The deploy failed" });
      w.reports(at, { status: "running" });
      expect(reason(w.send(agent(T), "thread.done", { sid: at, outcome: "Rolled back" }))).toBe("working");
      w.end(run);
      w.ok(agent(T), "thread.done", { sid: at, outcome: "Rolled back" });
      expect(w.session(at)).toMatchObject({ outcome: "Rolled back" });
    }));

  it("closes it when the log says it is idle, which is after it says the turn ended, and only once", () =>
    world((w) => {
      const { run, at } = running(w);
      w.end(run, "completed", { status: "running" });
      expect(w.session(at).done_at).toBeNull();
      w.reports(at);
      expect(w.session(at).done_at).not.toBeNull();
      w.ok(A, "thread.reopen", { sid: at });
      w.reports(at);
      expect(w.session(at).done_at).toBeNull();
    }));

  const raises: [string, (w: World, at: string) => void][] = [
    ["a need", (w, at) => void w.ok(agent(at), "thread.attention", { sid: at, what: "Roll it back?" })],
    ["a note", (w, at) => void w.ok(agent(at), "thread.ready", { sid: at, what: "The deploy failed" })],
    ["a result", (w, at) => void w.ok(agent(at), "result.add", { resultId: "res_0000000000000001", sid: at, kind: "preview", ref: "https://x.example.com", title: "A page" })],
  ];
  for (const type of ["session", "turn"]) {
    for (const [what, raise] of raises) {
      it(`is never quiet about ${what} of a ${type} run`, () =>
        world((w) => {
          const { s, run, at } = running(w, type);
          raise(w, at);
          w.end(run);
          expect(w.runs(s.id)[0]).toMatchObject({ status: "reported" });
          expect(w.session(at).done_at).toBeNull();
        }));
    }
  }

  for (const silent of [false, true]) {
    it(`is ${silent ? "quiet when a turn run ended with nothing to say" : "not quiet when a turn run said something"}`, () =>
      world((w) => {
        const { s, run } = running(w, "turn");
        // Another turn is the thread's last by the time its log is heard: the run is judged by its own.
        const lastTurn = { id: "tn_0000000000000009", status: "completed", text: "Done.", ...(!silent && { silent: true }) } as Summary["lastTurn"];
        w.end(run, "completed", { lastTurn }, silent ? 0 : 1);
        expect(w.runs(s.id)[0]).toMatchObject({ status: silent ? "quiet" : "reported" });
      }));
  }

  it("does not take what the thread said before for what a turn run says", () =>
    world((w) => {
      w.ok(agent(T), "thread.ready", { sid: T, what: "Done with the first part" });
      const { s, run } = running(w, "turn");
      w.end(run);
      expect(w.runs(s.id)[0]).toMatchObject({ status: "quiet" });
      expect(w.session(T).done_at).toBeNull();
    }));

  it("is reported after all when a quiet run's thread raises something later", () =>
    world((w) => {
      const { s, run, at } = running(w);
      w.end(run);
      w.ok(agent(at), "thread.ready", { sid: at, what: "It failed after all" });
      expect(w.runs(s.id)[0]).toMatchObject({ status: "reported" });
      // Opened by the rule, not by a person: a bot whose run it is may still end it.
      expect(w.session(at)).toMatchObject({ done_at: null, brought_back_at: null });
    }));

  it("is never quiet while its harness asks for something, before its turn ends or after", () =>
    world((w) => {
      const first = running(w);
      w.end(first.run, "completed", ask(w));
      expect(w.runs(first.s.id)[0]).toMatchObject({ status: "reported" });
      expect(w.session(first.at).done_at).toBeNull();

      w.tick(NINE + HOUR);
      const run = w.runs(first.s.id)[0]!;
      const at = run.started!.sessionId!;
      w.taken(run);
      w.end(run);
      expect(w.runs(first.s.id)[0]).toMatchObject({ status: "quiet" });
      w.reports(at, ask(w));
      expect(w.runs(first.s.id)[0]).toMatchObject({ status: "reported" });
      expect(w.session(at).done_at).toBeNull();
    }));
});

describe("runs that fail, or never end", () => {
  const fail = (w: World, id: string, at: number) => {
    w.tick(at);
    const run = w.runs(id)[0]!;
    w.taken(run);
    w.end(run, "failed");
    return run;
  };

  it("says each failure in one need, pauses at the third, and starts again on Resume", () =>
    world((w) => {
      const s = w.set();
      fail(w, s.id, NINE);
      expect(w.needs()).toMatchObject([{ options: JSON.stringify([{ label: "Stop it" }]) }]);
      fail(w, s.id, NINE + HOUR);
      expect(w.schedule(s.id).status).toBe("active");
      fail(w, s.id, NINE + 2 * HOUR);
      expect(w.schedule(s.id)).toMatchObject({ status: "paused", statusReason: "failures", nextAt: null });
      const needs = w.needs();
      expect(needs).toHaveLength(1);
      expect(needs[0]!.what).toMatch(/^Paused after 3 failed runs/);
      w.tick(NINE + 3 * HOUR);
      expect(w.runs(s.id)).toHaveLength(3);

      w.ok(A, "need.answer", { needId: needs[0]!.id, option: 0 });
      expect(w.schedule(s.id)).toMatchObject({ status: "active", nextAt: new Date(NINE + 4 * HOUR).toISOString() });
      expect(w.needs()).toEqual([]);
      // The count starts over.
      fail(w, s.id, NINE + 4 * HOUR);
      expect(w.schedule(s.id).status).toBe("active");
    }));

  it("forgets failures after a run that worked", () =>
    world((w) => {
      const s = w.set();
      fail(w, s.id, NINE);
      fail(w, s.id, NINE + HOUR);
      w.tick(NINE + 2 * HOUR);
      w.taken(w.runs(s.id)[0]!);
      w.end(w.runs(s.id)[0]!);
      expect(w.needs()).toEqual([]);
      fail(w, s.id, NINE + 3 * HOUR);
      expect(w.schedule(s.id).status).toBe("active");
    }));

  it("gives up a turn nobody took in, and one that never ends, so that the next slot runs", () =>
    world((w) => {
      const s = w.set();
      w.tick(NINE);
      w.tick(NINE + RUN_PENDING_MAX_MS);
      expect(w.runs(s.id)[0]).toMatchObject({ status: "failed", error: { code: "undelivered" } });
      expect(w.turns()).toEqual([]);
      w.tick(NINE + HOUR);
      const run = w.runs(s.id)[0]!;
      w.taken(run);
      w.tick(NINE + HOUR + RUN_MAX_MS);
      expect(w.runs(s.id).find((r) => r.id === run.id)).toMatchObject({ status: "failed", error: { code: "abandoned" } });
      expect(w.runs(s.id)[0]).toMatchObject({ status: "pending" });
      // Its turn ending after all changes nothing.
      w.end(run);
      expect(w.runs(s.id).find((r) => r.id === run.id)).toMatchObject({ status: "failed" });
    }));

  it("does not count a run a person stopped", () =>
    world((w) => {
      const s = w.set();
      w.tick(NINE);
      w.taken(w.runs(s.id)[0]!);
      w.end(w.runs(s.id)[0]!, "cancelled");
      expect(w.runs(s.id)[0]).toMatchObject({ status: "failed", error: { code: "cancelled" } });
      expect(w.needs()).toEqual([]);
    }));

  describe("a thread that takes no more turns until a person is back", () => {
    const attended = (w: World) => w.sql.exec("SELECT call FROM _owed WHERE call = 'SessionLog.attended'").length;
    const status = (w: World, ...ids: string[]) => ids.map((id) => w.schedule(id).status);
    const refuse = (w: World, run: ScheduleRun, until: number | null = null) => transact(w.sql, w.now, (tx) => runAccepted(tx, run.id, { ok: false, code: "agent_turns", until }));
    /** Two schedules of the thread's, and a turn of the first refused. */
    const held = (w: World) => {
      const [a, b] = [w.set({ action: { type: "turn" } }), w.set({ input: "Check the queue" })];
      w.sql.exec("DELETE FROM _owed WHERE call = 'SessionLog.attended'");
      w.tick(NINE);
      refuse(w, w.runs(a.id)[0]!);
      return [a.id, b.id] as const;
    };

    /** An ending a thread under it reported: the occurrence's number. */
    const ending = (w: World, child: string, seq: number, at = w.now) =>
      transact(w.sql, w.now, (tx) => {
        tx.occur({ key: `${child}:1:${seq}`, kind: "turn.completed", sessionId: child, by: "platform", at, audience: "org" });
        return w.sql.exec<{ occ: number }>("SELECT occ FROM meta")[0]!.occ;
      });
    const wakes = (w: World) => w.sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'SessionLog.wake'").map((r) => JSON.parse(r.body) as { ns: number[] });

    it("pauses all its schedules and asks once, and Resume sets them going", () =>
      world((w) => {
        const [a, b] = held(w);
        expect([w.schedule(a), w.schedule(b)]).toMatchObject([{ status: "paused", statusReason: "unattended" }, { status: "paused", statusReason: "unattended" }]);
        const needs = w.needs();
        expect(needs).toMatchObject([{ id: `nd_${T.slice(3)}`, options: JSON.stringify([{ label: "Resume" }]) }]);
        // The next refusals say nothing more, and of each thread under it only its first ending is kept.
        const [first, , other] = [ending(w, "cs_c1", 1), ending(w, "cs_c1", 2), ending(w, "cs_c2", 1)];
        transact(w.sql, w.now, (tx) => hold(tx, T, { ns: [first] }));
        transact(w.sql, w.now, (tx) => hold(tx, T, { ns: [first + 1, other!] }));
        expect(w.needs()).toEqual(needs);
        // It says how the thread is: it cannot be put away.
        expect(reason(w.send(A, "page.dismiss", { sid: T, needId: needs[0]!.id }))).toBe("not_dismissable");
        const turns = w.turns().length;
        w.ok(A, "need.answer", { needId: needs[0]!.id, option: 0 });
        expect(status(w, a, b)).toEqual(["active", "active"]);
        expect(w.needs()).toEqual([]);
        expect(attended(w)).toBe(1);
        // It is no message to the thread; what was held is sent as one wake.
        expect(w.turns()).toHaveLength(turns);
        expect(wakes(w)).toMatchObject([{ sessionId: T, ns: [first, other] }]);
        expect(w.session(T).held).toBeNull();
      }));

    it("goes on with a person's message, with one schedule resumed and with Run now, but not with an agent's word", () =>
      world((w) => {
        const [a, b] = held(w);
        w.reports(T, {}, [{ epoch: 1, seq: 100, kind: "message.received", by: "agent:cs_x", at: w.now, turnId: "tn_x" } as never]);
        expect(status(w, a, b)).toEqual(["paused", "paused"]);
        w.reports(T, {}, [{ epoch: 1, seq: 101, kind: "message.received", by: "user:usr_a", at: w.now, turnId: "tn_y" } as never]);
        expect(status(w, a, b)).toEqual(["active", "active"]);
        expect(w.needs()).toEqual([]);

        transact(w.sql, w.now, (tx) => hold(tx, T));
        w.ok(A, "schedule.change", { sid: T, scheduleId: b, status: "active" });
        expect(status(w, a, b)).toEqual(["active", "active"]);
        expect([w.needs(), attended(w)]).toEqual([[], 1]);

        w.sql.exec("DELETE FROM _owed WHERE call = 'SessionLog.attended'");
        transact(w.sql, w.now, (tx) => hold(tx, T));
        w.ok(A, "schedule.fire", { sid: T, scheduleId: b });
        expect(status(w, a, b)).toEqual(["active", "active"]);
        expect([w.needs(), attended(w)]).toEqual([[], 1]);
      }));

    it("leaves what a person paused, and stops being held when it is Done", () =>
      world((w) => {
        const s = w.set();
        w.ok(A, "schedule.change", { sid: T, scheduleId: s.id, status: "paused" });
        transact(w.sql, w.now, (tx) => hold(tx, T));
        w.ok(A, "need.answer", { needId: w.needs()[0]!.id, option: 0 });
        expect(status(w, s.id)).toEqual(["paused"]);

        const n = ending(w, "cs_c1", 1);
        transact(w.sql, w.now, (tx) => hold(tx, T, { ns: [n] }));
        const done = w.send(A, "thread.done", { sid: T }) as { opId: string };
        expect([w.session(T).held, w.needs()]).toEqual([null, []]);
        w.ok(A, "undo", { opId: done.opId });
        expect([w.session(T).held, w.needs()]).toMatchObject([JSON.stringify({ ns: [n], runs: [], until: null }), [{ state: "open" }]]);
      }));

    it("runs what had one time only once it goes on, as the same run, but not a slot of one that repeats", () =>
      world((w) => {
        const once = w.set({ action: { type: "turn" }, when: { type: "at", at: iso(NINE) } });
        const daily = w.set({ action: { type: "turn" } });
        w.tick(NINE);
        for (const id of [once.id, daily.id]) refuse(w, w.runs(id)[0]!);
        expect([w.schedule(once.id), w.schedule(daily.id)]).toMatchObject([{ status: "ended", statusReason: "fired" }, { status: "paused" }]);
        const before = w.runs(once.id);
        expect(before).toMatchObject([{ status: "failed", error: { code: "agent_turns" } }]);
        w.now += 3 * 3_600_000;
        w.ok(A, "need.answer", { needId: w.needs()[0]!.id, option: 0 });
        const after = w.runs(once.id);
        expect(after).toMatchObject([{ id: before[0]!.id, status: "pending", error: null, endedAt: null }]);
        expect(after[0]!.started!.turnId).not.toBe(before[0]!.started?.turnId);
        const sent = w.sql.exec<{ body: string }>("SELECT body FROM _owed WHERE key = ?", `run:${before[0]!.id}`).map((r) => r.body);
        expect(sent).toEqual([expect.stringContaining("180 minutes late")]);
        expect(w.runs(daily.id)).toMatchObject([{ status: "failed" }]);
      }));

    it("runs what had one time only, though that time came while it was paused", () =>
      world((w) => {
        const resultId = "res_0000000000000009";
        w.ok(agent(T), "result.add", { resultId, sid: T, kind: "pr", ref: "https://github.com/acme/app/pull/9", title: "Held" });
        const at = { type: "at", at: iso(NINE) };
        const once = w.set({ action: { type: "turn" }, when: at });
        const merged = w.set({ action: { type: "turn" }, when: { type: "event", event: "pull_request.merged", resultId } });
        const waiting = w.set({ action: { type: "turn" }, when: { type: "event", event: "pull_request.closed", resultId } });
        const mine = w.set({ action: { type: "turn" }, when: at });
        w.ok(A, "schedule.change", { sid: T, scheduleId: mine.id, status: "paused" });
        transact(w.sql, w.now, (tx) => hold(tx, T));
        w.sql.exec("UPDATE result SET state = 'merged' WHERE id = ?", resultId);
        w.tick(NINE + HOUR);
        expect([w.runs(once.id), w.runs(merged.id)]).toEqual([[], []]);
        w.ok(A, "need.answer", { needId: w.needs()[0]!.id, option: 0 });
        w.tick(w.now + 1);
        for (const [s, slot] of [[once, iso(NINE)], [merged, null]] as const) {
          expect(w.runs(s.id)).toMatchObject([{ status: "pending", scheduledAt: slot }]);
          expect(w.schedule(s.id)).toMatchObject({ status: "ended", statusReason: "fired" });
        }
        expect(w.schedule(waiting.id)).toMatchObject({ status: "ended", statusReason: "passed" });
        // What a person paused themselves is not brought back.
        w.ok(A, "schedule.change", { sid: T, scheduleId: mine.id, status: "active" });
        expect(w.schedule(mine.id)).toMatchObject({ status: "ended", statusReason: "passed" });
      }));

    it("sends what a person writes with Resume as their message", () =>
      world((w) => {
        held(w);
        const before = w.turns().length;
        const { turnId } = w.ok(A, "need.answer", { needId: w.needs()[0]!.id, option: 0, text: "Go on, and look at the queue first." }) as { turnId: string };
        expect(w.turns().slice(before)).toMatchObject([{ id: turnId, body: { input: "Go on, and look at the queue first." }, principal: { kind: "member" } }]);
        expect([w.session(T).held, w.needs()]).toEqual([null, []]);
      }));

    it("sends what a person writes with Resume though the hold ended while they typed; a press alone is told so", () =>
      world((w) => {
        w.set();
        transact(w.sql, w.now, (tx) => hold(tx, T, { until: DAY_END }));
        const needId = w.needs()[0]!.id;
        transact(w.sql, DAY_END, liftDue);
        const before = w.turns().length;
        expect(reason(w.send(A, "need.answer", { needId, option: 0 }))).toBe("not_open");
        const { turnId } = w.ok(A, "need.answer", { needId, option: 0, text: "Look at the queue first." }) as { turnId: string };
        expect(w.turns().slice(before)).toMatchObject([{ id: turnId, body: { input: "Look at the queue first." }, principal: { kind: "member" } }]);
      }));

    it("says it once more when it is held and what said so is not open, as a version before the state leaves it", () =>
      world((w) => {
        const [a] = held(w);
        const [need] = w.needs();
        w.sql.exec("UPDATE need SET state = 'answered' WHERE id = ?", need!.id);
        transact(w.sql, w.now, (tx) => hold(tx, T));
        expect(w.needs()).toMatchObject([{ id: need!.id }]);
        w.ok(A, "need.answer", { needId: need!.id, option: 0 });
        expect([status(w, a), w.session(T).held]).toEqual([["active"], null]);
      }));

    it("is not held until a time that is over: the run is tried again", () =>
      world((w) => {
        const s = w.set({ action: { type: "turn" } });
        w.tick(NINE);
        expect(() => refuse(w, w.runs(s.id)[0]!, w.now)).toThrow("agent_turns");
        expect([w.runs(s.id)[0]!.status, w.session(T).held, w.needs()]).toEqual(["pending", null, []]);
      }));

    it("leaves a schedule's own need, and what it has failed, as they were", () =>
      world((w) => {
        const s = w.set({ action: { type: "turn" } });
        w.tick(NINE);
        transact(w.sql, w.now, (tx) => runAccepted(tx, w.runs(s.id)[0]!.id, { ok: false, code: "forbidden" }));
        const own = w.needs();
        expect(own).toMatchObject([{ id: `nd_${s.id.slice(4)}` }]);
        transact(w.sql, w.now, (tx) => hold(tx, T, { until: DAY_END }));
        expect(w.needs()).toHaveLength(2);
        transact(w.sql, DAY_END, liftDue);
        expect(status(w, s.id)).toEqual(["active"]);
        expect(w.needs()).toEqual(own);
        expect(w.sql.exec("SELECT failures FROM schedule WHERE id = ?", s.id)).toEqual([{ failures: 1 }]);
      }));

    it("goes on by itself when the day's bound ends, though not when a person is needed", () =>
      world((w) => {
        const [a, b] = [w.set({ action: { type: "turn" } }), w.set()];
        w.tick(NINE);
        const n = ending(w, "cs_c1", 1);
        refuse(w, w.runs(a.id)[0]!, DAY_END);
        // Held already, a wake is not tried: what the log said stays.
        transact(w.sql, w.now, (tx) => hold(tx, T, { ns: [n] }));
        expect(w.needs()).toMatchObject([{ what: expect.stringContaining("midnight UTC") }]);
        transact(w.sql, DAY_END - 1, liftDue);
        expect(status(w, a.id, b.id)).toEqual(["paused", "paused"]);
        transact(w.sql, DAY_END, liftDue);
        expect(status(w, a.id, b.id)).toEqual(["active", "active"]);
        expect([w.needs(), w.session(T).held, wakes(w)]).toMatchObject([[], null, [{ ns: [n] }]]);

        transact(w.sql, w.now, (tx) => hold(tx, T, { until: DAY_END }));
        transact(w.sql, w.now, (tx) => hold(tx, T, { until: null }));
        transact(w.sql, DAY_END, liftDue);
        expect(status(w, a.id, b.id)).toEqual(["paused", "paused"]);
        expect(w.needs()).toMatchObject([{ what: expect.stringContaining("until you resume it") }]);
      }));

    it("keeps what it has not heard for as long as it is held", () =>
      world((w) => {
        const [kept, other] = [ending(w, "cs_c1", 1, 1), ending(w, "cs_c2", 1, 1)];
        transact(w.sql, w.now, (tx) => hold(tx, T, { ns: [kept] }));
        age(w.sql, w.now);
        expect(w.sql.exec("SELECT n FROM occurrence WHERE n IN (?, ?)", kept, other)).toEqual([{ n: kept }]);
      }));

    it("takes over what was paused before it was a state of the thread, with one need for all", () =>
      world((w) => {
        const [a, b] = [w.set(), w.set({ action: { type: "turn" } })];
        // As the version before left them: each schedule paused with a need of its own, here one of them put away.
        w.sql.exec("ALTER TABLE session DROP COLUMN held");
        w.sql.exec("ALTER TABLE session DROP COLUMN lifts");
        w.sql.exec("UPDATE schedule SET status = 'paused', status_by = 'platform', status_reason = 'unattended', next_at = NULL");
        for (const [s, state] of [[a, "open"], [b, "void"]] as const) {
          w.sql.exec("INSERT INTO need (id, session_id, what, options, state, at_seq, created_at, version, audience) VALUES (?, ?, 'Paused', '[{\"label\":\"Resume\"}]', ?, 4, 5, 1, 'org')", `nd_${s.id.slice(4)}`, T, state);
        }
        const step = () => addHeld(w.sql, (table) => new Set(w.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name)));
        const { version } = w.sql.exec<{ version: number }>("SELECT version FROM meta")[0]!;
        step();
        step();
        const need = `nd_${T.slice(3)}`;
        expect(w.needs()).toMatchObject([{ id: need }]);
        expect(w.sql.exec("SELECT at_seq, created_at, version FROM need WHERE id = ?", need)).toEqual([{ at_seq: 4, created_at: 5, version: version + 1 }]);
        expect(w.session(T)).toMatchObject({ lifts: 0, blocked: 1, version: version + 1 });
        w.ok(A, "need.answer", { needId: w.needs()[0]!.id, option: 0 });
        expect(status(w, a.id, b.id)).toEqual(["active", "active"]);
        expect([w.needs(), w.session(T).held]).toEqual([[], null]);

        // Reverted while held, and landed again: that version closed the thread's need, and paused with one per schedule.
        const n = ending(w, "cs_c1", 1);
        transact(w.sql, w.now, (tx) => hold(tx, T, { ns: [n] }));
        w.sql.exec("UPDATE need SET state = 'answered' WHERE id = ?", need);
        w.sql.exec("UPDATE need SET state = 'open' WHERE id = ?", `nd_${b.id.slice(4)}`);
        step();
        expect(w.needs()).toMatchObject([{ id: need }]);
        expect(JSON.parse(String(w.session(T).held))).toMatchObject({ ns: [n] });
      }));
  });

  it("runs nothing as someone who left, whatever makes it active, until they are back", () =>
    world((w) => {
      const s = w.set();
      transact(w.sql, w.now, (tx) => ownerGone(tx, "usr_a"));
      expect(w.schedule(s.id)).toMatchObject({ status: "paused", statusReason: "owner_gone" });
      expect(w.needs()).toMatchObject([{ options: JSON.stringify([{ label: "Stop it" }]) }]);
      const when = { type: "cron", cron: "0 9 * * *", timezone: "UTC" };
      const own = agent(T);
      expect(reason(w.send(own, "schedule.set", { sid: T, when, input: "x", action: { type: "turn" } }))).toBe("owner_gone");
      expect(reason(w.send(own, "schedule.fire", { sid: T, scheduleId: s.id }))).toBe("owner_gone");
      expect(reason(w.send(A, "schedule.change", { sid: T, scheduleId: s.id, status: "active" }))).toBe("owner_gone");
      // As an Undo would.
      w.sql.exec("UPDATE schedule SET status = 'active', next_at = ? WHERE id = ?", NINE, s.id);
      w.tick(NINE);
      expect(w.schedule(s.id).status).toBe("paused");
      expect(w.runs(s.id)).toEqual([]);

      seen(w.sql, A);
      w.ok(A, "schedule.change", { sid: T, scheduleId: s.id, status: "active" });
      w.tick(NINE + HOUR);
      expect(w.runs(s.id)).toHaveLength(1);
    }));
});

describe("who changes a schedule, and what a thread's Done does to it", () => {
  it("ends with its thread's Done, and is back with its Undo", () =>
    world((w) => {
      const s = w.set();
      const done = w.send(A, "thread.done", { sid: T }) as { opId: string };
      expect(w.schedule(s.id)).toMatchObject({ status: "ended", statusReason: "done", nextAt: null });
      expect(reason(w.send(A, "schedule.set", { sid: T, when: { type: "cron", cron: "0 9 * * *", timezone: "UTC" }, input: "x", action: { type: "turn" } }))).toBe("done");
      w.ok(A, "undo", { opId: done.opId });
      expect(w.schedule(s.id)).toMatchObject({ status: "active", nextAt: iso(NINE) });
    }));

  it("stays ended when its Undo comes to a thread that is Done since", () =>
    world((w) => {
      const s = w.set();
      const ended = w.send(A, "schedule.end", { sid: T, scheduleId: s.id }) as { opId: string };
      w.ok(A, "thread.done", { sid: T });
      w.ok(A, "undo", { opId: ended.opId });
      expect(w.schedule(s.id)).toMatchObject({ status: "ended", nextAt: null });
    }));

  it("is not back by Undo where its thread has as many as it may", () =>
    world((w) => {
      const s = w.set();
      const ended = w.send(A, "schedule.end", { sid: T, scheduleId: s.id }) as { opId: string };
      for (let i = 0; i < SCHEDULES_MAX; i++) w.set({ input: `n${i}` });
      expect(reason(w.send(A, "undo", { opId: ended.opId }))).toBe("schedule_limit");
      expect(w.schedule(s.id).status).toBe("ended");
    }));

  it("runs at most three at once, asked for or not, and not for an agent once a person paused it", () =>
    world((w) => {
      const s = w.set();
      const fire = (p = A) => reason(w.send(p, "schedule.fire", { sid: T, scheduleId: s.id }));
      w.ok(A, "schedule.change", { sid: T, scheduleId: s.id, status: "paused" });
      expect(fire(agent(T))).toBe("user_set");
      expect([fire(), fire(), fire()]).toEqual([undefined, undefined, undefined]);
      expect(fire()).toBe("too_many_runs");
    }));

  it("keeps a person's words from an agent, which may still pause it; a run may stop it and set none", () =>
    world((w) => {
      const s = w.set();
      w.tick(NINE);
      const run = agent(w.runs(s.id)[0]!.started!.sessionId!);
      expect(reason(w.send(agent(T), "schedule.change", { sid: T, scheduleId: s.id, input: "Other" }))).toBe("user_set");
      expect(reason(w.send(run, "schedule.set", { sid: run.session, when: { type: "cron", cron: "0 9 * * *", timezone: "UTC" }, input: "x", action: { type: "turn" } }))).toBe("in_run");
      w.ok(agent(T), "schedule.change", { sid: T, scheduleId: s.id, status: "paused" });
      w.ok(A, "schedule.change", { sid: T, scheduleId: s.id, status: "paused" });
      w.ok(run, "schedule.end", { sid: T, scheduleId: s.id });
      expect(w.schedule(s.id)).toMatchObject({ status: "ended", statusReason: null });
      expect(reason(w.send(A, "schedule.fire", { sid: T, scheduleId: s.id }))).toBe("ended");
    }));

  it("runs now beside the slot, and refuses what it cannot keep", () =>
    world((w) => {
      const s = w.set();
      const run = w.ok<ScheduleRun>(A, "schedule.fire", { sid: T, scheduleId: s.id });
      expect(run).toMatchObject({ manual: true, scheduledAt: null, status: "pending" });
      expect(w.schedule(s.id).nextAt).toBe(iso(NINE));
      const before = w.sql.exec("SELECT id FROM schedule").length;
      const set = (when: unknown, more = {}) => w.send(A, "schedule.set", { sid: T, when, input: "x", action: { type: "turn" }, ...more });
      expect(reason(set({ type: "cron", cron: "*/5 * * * *", timezone: "UTC" }))).toBe("too_frequent");
      expect(set({ type: "cron", cron: "0 9 * * *", timezone: "Nowhere/City" })).toHaveProperty("error");
      expect(set({ type: "at", at: new Date(START - HOUR).toISOString() })).toHaveProperty("error");
      expect(set({ type: "cron", cron: "0 9 * * *", timezone: "UTC" }, { endsAt: new Date(START + MIN).toISOString() })).toHaveProperty("error");
      expect(w.sql.exec("SELECT id FROM schedule")).toHaveLength(before);
      expect(reason(w.send(A, "schedule.change", { sid: T, scheduleId: s.id, endsAt: new Date(START + MIN).toISOString() }))).toBe("endsAt");
      expect(w.schedule(s.id)).toMatchObject({ status: "active", endsAt: null });
      for (let i = 1; i < SCHEDULES_MAX; i++) w.set({ input: `n${i}` });
      expect(reason(set({ type: "cron", cron: "0 9 * * *", timezone: "UTC" }))).toBe("schedule_limit");
    }));

  it("keeps its thread from ageing, and is in the feed", () =>
    world((w) => {
      const s = w.set();
      w.thread("cs_0000000000000002");
      w.thread("cs_0000000000000003");
      w.ok(A, "thread.bot", { sid: "cs_0000000000000003", bot: true });
      const later = START + 400 * 24 * HOUR;
      age(w.sql, later);
      expect(w.session(T).earlier_at).toBeNull();
      expect(w.session("cs_0000000000000002").earlier_at).not.toBeNull();
      expect(w.session("cs_0000000000000003").earlier_at).toBeNull(); // nor does a bot age
      const frame = feed(w.sql, later, A, {}) as { rows: { kind: string; id: string }[] };
      expect(frame.rows.filter((r) => r.kind === "schedule").map((r) => r.id)).toEqual([s.id]);
    }));
});
