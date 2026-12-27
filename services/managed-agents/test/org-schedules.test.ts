import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import { checkIn, nextCheckIn } from "../src/actors/org/check-in.js";
import type { Schedule, ScheduleRun } from "../src/api-objects/schedule.js";
import type { MutateReply, SummaryPub } from "../src/actors/org/contract.js";
import type { Summary } from "../src/actors/session-log/contract.js";
import { acceptSummary, feed, mutate } from "../src/actors/org/feed.js";
import { acceptPull, age } from "../src/actors/org/work.js";
import { RUN_MAX_MS, RUN_PENDING_MAX_MS, SCHEDULES_MAX } from "../src/actors/org/limits.js";
import { readSession } from "../src/actors/org/records.js";
import { STEPS } from "../src/actors/org/schema.js";
import { listRuns, listSchedules } from "../src/actors/org/schedule-reads.js";
import { ownerGone, runAccepted } from "../src/actors/org/schedule-turns.js";
import { runSchedules } from "../src/actors/org/schedules.js";
import { seen } from "../src/actors/org/sessions.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { releaseHeld } from "../src/actors/org/unattended.js";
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

  describe("a thread the removed limit on unattended turns had stopped", () => {
    const need = `nd_${T.slice(3)}`;
    /** As the limit left it: its schedules paused, a need with Resume, and what waited. */
    const stop = (w: World, held: { ns: number[]; runs: string[] } | null = { ns: [], runs: [] }) => {
      w.sql.exec("UPDATE session SET held = ? WHERE id = ?", held && JSON.stringify({ ...held, until: null }), T);
      w.sql.exec("UPDATE schedule SET status = 'paused', status_by = 'platform', status_reason = 'unattended', next_at = NULL WHERE session_id = ? AND status = 'active'", T);
      if (held) w.sql.exec("INSERT INTO need (id, session_id, what, options, state, at_seq, created_at, version, audience) VALUES (?, ?, 'Paused', '[{\"label\":\"Resume\"}]', 'open', 4, 5, 1, 'org')", need, T);
    };
    const letGo = (w: World) => transact(w.sql, w.now, releaseHeld);
    /** An ending a thread under it reported: the occurrence's number. */
    const ending = (w: World, child: string) =>
      transact(w.sql, w.now, (tx) => {
        tx.occur({ key: `${child}:1:1`, kind: "turn.completed", sessionId: child, by: "platform", at: w.now, audience: "org" });
        return w.sql.exec<{ occ: number }>("SELECT occ FROM meta")[0]!.occ;
      });
    const wakes = (w: World) => w.sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'SessionLog.wake'").map((r) => JSON.parse(r.body) as { ns: number[] });

    it("goes on by itself: its schedules, its need, and what it had not heard as one wake", () =>
      world((w) => {
        const [a, mine] = [w.set(), w.set({ input: "Check the queue" })];
        w.ok(A, "schedule.change", { sid: T, scheduleId: mine.id, status: "paused" });
        const ns = [ending(w, "cs_c1"), ending(w, "cs_c2")];
        stop(w, { ns, runs: [] });
        letGo(w);
        expect(w.schedule(a.id)).toMatchObject({ status: "active", statusReason: null, nextAt: iso(NINE) });
        // What a person paused stays so.
        expect(w.schedule(mine.id).status).toBe("paused");
        expect([w.session(T).held, w.needs()]).toEqual([null, []]);
        expect(wakes(w)).toMatchObject([{ sessionId: T, ns }]);
        letGo(w);
        expect(wakes(w)).toHaveLength(1);
      }));

    it("goes on though only its schedules say it was stopped", () =>
      world((w) => {
        const s = w.set();
        stop(w, null);
        letGo(w);
        expect(w.schedule(s.id).status).toBe("active");
      }));

    it("runs what had one time only, refused or come meanwhile, but not a slot of one that repeats", () =>
      world((w) => {
        const refused = w.set({ action: { type: "turn" }, when: { type: "at", at: iso(NINE) } });
        const later = w.set({ action: { type: "turn" }, when: { type: "at", at: iso(NINE + MIN) } });
        const daily = w.set({ action: { type: "turn" } });
        w.tick(NINE);
        const runs = [refused, daily].map((s) => w.runs(s.id)[0]!);
        for (const r of runs) w.sql.exec("UPDATE schedule_run SET status = 'failed', ended_at = ? WHERE id = ?", w.now, r.id);
        stop(w, { ns: [], runs: [runs[0]!.id] });
        w.now += 3 * HOUR;
        letGo(w);
        w.tick(w.now + 1);
        expect(w.runs(refused.id)).toMatchObject([{ id: runs[0]!.id, status: "pending" }]);
        expect(w.runs(later.id)).toMatchObject([{ status: "pending", scheduledAt: iso(NINE + MIN) }]);
        expect(w.runs(daily.id)).toMatchObject([{ status: "failed" }]);
      }));

    it("takes a person's Resume pressed before that", () =>
      world((w) => {
        const s = w.set();
        stop(w);
        w.ok(A, "need.answer", { needId: need, option: 0 });
        expect([w.schedule(s.id).status, w.session(T).held, w.needs()]).toEqual(["active", null, []]);
      }));

    it("stays as it is while Done, and goes on once an Undo brings it back", () =>
      world((w) => {
        w.set();
        stop(w);
        const done = w.send(A, "thread.done", { sid: T }) as { opId: string };
        letGo(w);
        w.ok(A, "undo", { opId: done.opId });
        letGo(w);
        expect([w.session(T).held, w.needs()]).toEqual([null, []]);
      }));

    it("stays paused for its owner, when they left", () =>
      world((w) => {
        const s = w.set();
        stop(w);
        transact(w.sql, w.now, (tx) => ownerGone(tx, "usr_a"));
        letGo(w);
        expect(w.schedule(s.id)).toMatchObject({ status: "paused", statusReason: "owner_gone" });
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

describe("a bot nothing has woken (design 028 5.10)", () => {
  const DAY = 24 * HOUR;
  const bot = (w: World) => w.ok(agent(T), "thread.bot", { sid: T, bot: true });
  /** Org's hourly pass, at `at`; how many check-ins are owed in all. */
  const pass = (w: World, at: number): number => {
    w.now = at;
    transact(w.sql, at, checkIn);
    return w.sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'SessionLog.accept'").filter((r) => r.body.includes("platform:check-in")).length;
  };
  /** A turn of T ends now. */
  const turn = (w: World, cause: string | null, kind = "completed", said = 0): void => {
    const at = w.now + 1;
    w.reports(T, { lastTurn: { status: kind, endedAt: iso(at) } } as unknown as Partial<Summary>, [{ epoch: 1, seq: at, kind: `turn.${kind}`, by: "platform", at, cause, turnId: "tn_000000000001", said }]);
  };
  const due = (w: World) => nextCheckIn(w.sql, readSession(w.sql, T)!);

  it("is woken after a day, once, and less often until something else does", () =>
    world((w) => {
      bot(w);
      const made = readSession(w.sql, T)!.checked_at!;
      expect(pass(w, made + DAY - 1)).toBe(0);
      expect(pass(w, made + DAY)).toBe(1);
      // Its computer has not taken it yet: not another at each pass.
      expect(pass(w, made + DAY + HOUR)).toBe(1);
      let sent = 1;
      for (const days of [2, 4, 7, 7]) {
        // Whatever became of the last: an unanswered question does not come back every day.
        turn(w, "platform:check-in", days === 4 ? "failed" : "completed", days === 2 ? 1 : 0);
        const ended = w.now;
        expect(due(w)).toBe(ended + days * DAY);
        expect(pass(w, ended + days * DAY - 1)).toBe(sent);
        expect(pass(w, ended + days * DAY)).toBe(++sent);
      }
      // One its computer refused woke nothing: the wait stays.
      const asked = w.now;
      w.reports(T, { inbox: [{ id: "tn_000000000003", kind: "turn", by: "user:usr_a", at: iso(w.now), text: "hi", error: "refused" }] });
      expect(readSession(w.sql, T)!.checks).toBe(5);
      expect(due(w)).toBe(asked + 7 * DAY);
      turn(w, null);
      expect(due(w)).toBe(w.now + DAY);
    }));

  it("is let be while it lives by its own clock, works, or is no open bot of someone here", () =>
    world((w) => {
      expect(pass(w, START + 9 * DAY)).toBe(0);
      bot(w);
      turn(w, "run:run_1");
      expect(pass(w, w.now + DAY - HOUR)).toBe(0);
      // A message its computer has not taken yet is about to run in it.
      w.reports(T, { inbox: [{ id: "tn_000000000002", kind: "turn", by: "user:usr_a", at: iso(w.now), text: "hi", error: null }] });
      expect(pass(w, w.now + 9 * DAY)).toBe(0);
      w.reports(T, { status: "running", inbox: [] });
      expect(pass(w, w.now + 9 * DAY)).toBe(0);
      turn(w, null);
      w.ok(A, "thread.done", { sid: T });
      expect(due(w)).toBeNull();
      expect(pass(w, w.now + 9 * DAY)).toBe(0);
      w.ok(A, "thread.reopen", { sid: T });
      expect(due(w)).not.toBeNull();
      transact(w.sql, w.now, (tx) => ownerGone(tx, "usr_a"));
      expect(due(w)).toBeNull();
      expect(pass(w, w.now + 9 * DAY)).toBe(0);
    }));

  it("is given a first turn when its person makes a conversation one, not when it is new", () =>
    world((w) => {
      const asked = () => w.turns().filter((t) => t.body.input.includes("made this thread a bot")).length;
      w.ok(A, "thread.bot", { sid: T, bot: true });
      expect(asked()).toBe(0);
      w.ok(A, "thread.bot", { sid: T, bot: false });
      turn(w, null);
      w.ok(A, "thread.bot", { sid: T, bot: true });
      expect(asked()).toBe(1);
      // However long it was quiet before.
      expect(due(w)).toBe(w.now + DAY);
    }));

  it("is told by its runs, which do not write its Doc", () =>
    world((w) => {
      const s = w.set();
      w.tick(NINE);
      expect(w.turns()[0]!.body.input).toContain("write there what the next run needs");
      w.end(w.runs(s.id)[0]!);
      bot(w);
      w.tick(NINE + HOUR);
      expect(w.turns()[1]!.body.input).toContain(`in one tell_thread to ${T}`);
      expect(w.turns()[1]!.body.input).not.toContain("write there what the next run needs");
    }));

  it("is not told by the runs of a thread beneath it, which may be idle or Done: those speak to the person", () =>
    world((w) => {
      const over = "cs_0000000000000003";
      w.thread(over);
      w.ok(A, "thread.bot", { sid: over, bot: true });
      w.ok(A, "thread.place", { sid: T, parent: over });
      w.set();
      w.tick(NINE);
      expect(w.turns()[0]!.body.input).toContain("To tell them something, call mark_ready");
      expect(w.turns()[0]!.body.input).not.toContain("tell_thread");
    }));
});
