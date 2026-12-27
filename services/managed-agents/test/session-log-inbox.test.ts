import { describe, expect, it } from "vitest";

import { INBOX_KEEP_MS, INBOX_MAX_WAITING } from "../src/actors/session-log/durable-object.js";
import { surfaceIdFor } from "../src/ids/surface-ids.js";
import { accessOf, agent, MACHINE, MATE_ID, member, openLog, OWNER_ID, platform } from "./session-log-kit.js";
import type { Actor } from "../src/api-objects/objects.js";
import { UNATTENDED_DAY_MAX, UNATTENDED_TURNS_MAX, refusing, takenUnattended, type Unattended } from "../src/actors/session-log/unattended.js";

/** Tracks and threads, spec 36.2 and 40.2: the log's access, its inbox, and the drain it owes its machine. */

const turn = (id: string, input = "hello") => ({ id, kind: "turn" as const, body: { input } });

describe("access", () => {
  it("reads Org once when it holds none, and answers not_found when Org has none", async () => {
    const log = await openLog();
    expect(await log.stub.accept(member(), turn("tn_a"))).toMatchObject({ ok: true, outcome: { state: "waiting" } });
    expect(await log.stub.accept(member(), turn("tn_b"))).toMatchObject({ ok: true });
    expect(log.fakes.accessReads).toBe(1);

    const none = await openLog({ access: null });
    expect(await none.stub.accept(member(), turn("tn_a"))).toEqual({ ok: false, code: "not_found" });
    // Nothing was learned: the next call asks again.
    none.fakes.access = accessOf();
    expect(await none.stub.accept(member(), turn("tn_a"))).toMatchObject({ ok: true });
  });

  it("answers another organization's principal not_found", async () => {
    const log = await openLog();
    await log.stub.accept(member(), turn("tn_a"));
    expect(await log.stub.accept(member("usr_x", { org: "org_other" }), turn("tn_b"))).toEqual({ ok: false, code: "not_found" });
  });

  it("keeps a pushed access only when its revision is newer", async () => {
    const log = await openLog();
    await log.stub.setAccess(accessOf({ revision: 5, writers: [`user:${MATE_ID}`] }));
    await log.stub.setAccess(accessOf({ revision: 4, writers: "members" }));
    await log.stub.append(log.identity, 1, []);
    expect(await log.stub.accept(member(), turn("tn_a"))).toEqual({ ok: false, code: "forbidden" });
    expect(await log.stub.accept(member(MATE_ID), turn("tn_a"))).toMatchObject({ ok: true });
    expect(log.fakes.accessReads).toBe(0);
    await log.stub.setAccess(accessOf({ revision: 6, writers: "members" }));
    expect(await log.stub.accept(member(), turn("tn_b"))).toMatchObject({ ok: true });
  });
});

describe("accept", () => {
  it("authorizes by kind", async () => {
    const log = await openLog({ access: accessOf({ writers: [`user:${MATE_ID}`, "agent:cs_parent"] }) });
    const owner = member();
    const mate = member(MATE_ID);
    // A turn, an answer, a dismiss: the writers and the platform.
    for (const kind of ["turn", "answer", "dismiss"] as const) {
      expect(await log.stub.accept(owner, { id: `o_${kind}`, kind, body: {} })).toEqual({ ok: false, code: "forbidden" });
      expect(await log.stub.accept(mate, { id: `m_${kind}`, kind, body: {} })).toMatchObject({ ok: true });
      expect(await log.stub.accept(agent("cs_parent"), { id: `a_${kind}`, kind, body: {} })).toMatchObject({ ok: true });
      expect(await log.stub.accept(agent("cs_stranger"), { id: `s_${kind}`, kind, body: {} })).toEqual({ ok: false, code: "forbidden" });
      expect(await log.stub.accept(platform, { id: `p_${kind}`, kind, body: {} })).toMatchObject({ ok: true });
    }
    // An interrupt: any person who reached the session, and a listed agent.
    expect(await log.stub.accept(owner, { id: "o_int", kind: "interrupt", body: {} })).toMatchObject({ ok: true });
    expect(await log.stub.accept(agent("cs_stranger"), { id: "s_int", kind: "interrupt", body: {} })).toEqual({ ok: false, code: "forbidden" });
    // Settings: the owner and the people who write it; never an agent or the platform.
    expect(await log.stub.accept(owner, { id: "o_set", kind: "settings", body: { model: "x" } })).toMatchObject({ ok: true });
    expect(await log.stub.accept(mate, { id: "m_set", kind: "settings", body: { model: "x" } })).toMatchObject({ ok: true });
    expect(await log.stub.accept(agent("cs_parent"), { id: "a_set", kind: "settings", body: { model: "x" } })).toEqual({ ok: false, code: "forbidden" });
    expect(await log.stub.accept(platform, { id: "p_set", kind: "settings", body: { model: "x" } })).toEqual({ ok: false, code: "forbidden" });
  });

  it("takes the turn a thread was started with from an agent that may not write to it, and nothing else", async () => {
    const access = accessOf({ writers: [`user:${MATE_ID}`] });
    const starter = agent("cs_stranger");
    const forbidden = { ok: false, code: "forbidden" };
    const log = await openLog({ access });
    for (const kind of ["answer", "dismiss", "interrupt", "settings"] as const) {
      expect(await log.stub.accept(starter, { id: `s_${kind}`, kind, body: {} }, { starts: true })).toEqual(forbidden);
    }
    expect(await log.stub.accept(starter, turn("tn_first"), { starts: true })).toMatchObject({ ok: true, duplicate: false });
    // Org sends it again when it did not hear the answer.
    expect(await log.stub.accept(starter, turn("tn_first"), { starts: true })).toMatchObject({ ok: true, duplicate: true });
    expect(await log.stub.accept(starter, turn("tn_second"))).toEqual(forbidden);
    expect(await log.stub.accept(starter, turn("tn_second"), { starts: true })).toEqual(forbidden);

    // Events and no entry: a log that was used, whose entries are swept.
    const used = await openLog({ access });
    await used.stub.append(used.identity, 1, [used.ev(1, "x.y", null, {})]);
    expect(await used.stub.accept(starter, turn("tn_first"), { starts: true })).toEqual(forbidden);
  });

  it("answers not_found to a person who may neither read nor write it, as the session API does", async () => {
    // Owner only (`owner` access): the owner's audience, written by the owner.
    const log = await openLog({ access: accessOf({ audience: `member:${OWNER_ID}`, writers: [`user:${OWNER_ID}`] }) });
    expect(await log.stub.accept(member(), turn("tn_owner"))).toMatchObject({ ok: true });
    for (const kind of ["turn", "answer", "dismiss", "interrupt", "settings"] as const) {
      expect(await log.stub.accept(member(MATE_ID), { id: `m_${kind}`, kind, body: {} })).toEqual({ ok: false, code: "not_found" });
    }
    // Granted (`people`): the person writes it; revoked, not_found again.
    await log.stub.setAccess(accessOf({ revision: 2, audience: `member:${OWNER_ID}`, writers: [`user:${OWNER_ID}`, `user:${MATE_ID}`], readers: [`user:${MATE_ID}`] }));
    expect(await log.stub.accept(member(MATE_ID), turn("tn_mate"))).toMatchObject({ ok: true });
    expect(await log.stub.accept(member(MATE_ID), { id: "m_set2", kind: "settings", body: { model: "x" } })).toMatchObject({ ok: true });
    await log.stub.setAccess(accessOf({ revision: 3, audience: `member:${OWNER_ID}`, writers: [`user:${OWNER_ID}`] }));
    expect(await log.stub.accept(member(MATE_ID), turn("tn_mate2"))).toEqual({ ok: false, code: "not_found" });
    // A person who reads it but may not write it is told so.
    await log.stub.setAccess(accessOf({ revision: 4, audience: "org", writers: [`user:${OWNER_ID}`] }));
    expect(await log.stub.accept(member(MATE_ID), turn("tn_mate3"))).toEqual({ ok: false, code: "forbidden" });
  });

  it("lets everyone in a Slack thread its members write drive it, and no one else outside its audience", async () => {
    // A Slack session: the owner's audience, written by members (who are in the thread).
    const log = await openLog({ access: accessOf({ audience: `member:${OWNER_ID}`, writers: "members" }) });
    const fromSlack = member(MATE_ID, { via: "slack" });
    const unlinked = member("slack:T1:U1", { via: "slack", audiences: [] });
    expect(await log.stub.accept(fromSlack, turn("tn_slack"))).toMatchObject({ ok: true });
    expect(await log.stub.accept(unlinked, turn("tn_unlinked"))).toMatchObject({ ok: true });
    expect(await log.stub.accept(member(), turn("tn_owner"))).toMatchObject({ ok: true });
    // The same person from the dashboard, opc or the API does not see it, so cannot drive it.
    expect(await log.stub.accept(member(MATE_ID), turn("tn_api"))).toEqual({ ok: false, code: "not_found" });
    expect(await log.stub.accept(member(MATE_ID, { kind: "key", via: "api" }), turn("tn_key"))).toEqual({ ok: false, code: "not_found" });
    expect((await log.stub.events({}, member(MATE_ID))).ok).toBe(false);
  });

  it("lets in the agent that started a thread its members write: a member-owned track's agent starts a thread (spec 40.7)", async () => {
    // What Org.access answers for a thread the track's agent started with start_thread: `writers` stays
    // 'members' (the owner's sessions), and the agent is in `agents` and `readers`.
    const thread = accessOf({ writers: "members", agents: ["agent:cs_track"], readers: ["agent:cs_track"] });
    const log = await openLog({ access: thread });
    expect(await log.stub.accept(agent("cs_track"), turn("tn_first", "the brief"))).toMatchObject({ ok: true });
    expect(await log.stub.accept(agent("cs_track"), { id: "in_1", kind: "interrupt", body: {} })).toMatchObject({ ok: true });
    expect(await log.stub.accept(agent("cs_stranger"), turn("tn_stranger"))).toEqual({ ok: false, code: "forbidden" });
    // `agents` never widens settings, which stay the owner's and the members'.
    expect(await log.stub.accept(agent("cs_track"), { id: "st_1", kind: "settings", body: { model: "x" } })).toEqual({ ok: false, code: "forbidden" });
  });

  it("reads Org again when its stored access predates `agents`", async () => {
    const log = await openLog({ access: accessOf({ writers: "members", agents: ["agent:cs_track"], readers: ["agent:cs_track"] }) });
    expect(await log.stub.accept(member(), turn("tn_before"))).toMatchObject({ ok: true });
    const reads = log.fakes.accessReads;
    // A row stored by the previous version (same revision, no agents column), loaded as at a restart.
    await log.inside((instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO access (k, owner, audience, writers, readers, machine, revision) VALUES (1, ?, 'org', '\"members\"', '[]', ?, 1)", accessOf().owner, MACHINE);
      (instance as unknown as { open(): void }).open();
    });
    expect(await log.stub.accept(agent("cs_track"), turn("tn_after"))).toMatchObject({ ok: true });
    expect(log.fakes.accessReads).toBe(reads + 1);
  });

  it("is idempotent on the id: duplicate with the entry's outcome, conflict on another body", async () => {
    const log = await openLog();
    expect(await log.stub.accept(member(), turn("tn_a"))).toEqual({ ok: true, id: "tn_a", duplicate: false, outcome: { state: "waiting" } });
    expect(await log.stub.accept(member(), turn("tn_a"))).toEqual({ ok: true, id: "tn_a", duplicate: true, outcome: { state: "waiting" } });
    expect(await log.stub.accept(member(), turn("tn_a", "other"))).toEqual({ ok: false, code: "idempotency_conflict" });
    expect(await log.stub.accept(member(), { id: "tn_a", kind: "answer", body: { input: "hello" } })).toEqual({ ok: false, code: "idempotency_conflict" });
    await log.stub.delivered("tn_a", { ok: true, result: { turn: { id: "tn_a", status: "running" } } });
    expect(await log.stub.accept(member(), turn("tn_a"))).toEqual({ ok: true, id: "tn_a", duplicate: true, outcome: { state: "delivered", result: { turn: { id: "tn_a", status: "running" } } } });
    await log.stub.accept(member(), turn("tn_b"));
    await log.stub.delivered("tn_b", { ok: false, code: "queue_full", message: "full" });
    expect(await log.stub.accept(member(), turn("tn_b"))).toMatchObject({ outcome: { state: "refused", error: { code: "queue_full", message: "full" } } });
    // The host's status and fields are kept: a repeat answers as the drain did.
    const cancel = { id: "ie_c", kind: "cancel" as const, body: { turnId: "tn_b" } };
    await log.stub.accept(member(), cancel);
    await log.stub.delivered("ie_c", { ok: false, code: "turn_not_cancellable", message: "the turn is running", status: 409, turn: { id: "tn_b", status: "running" } });
    expect(await log.stub.accept(member(), cancel)).toMatchObject({ outcome: { state: "refused", error: { code: "turn_not_cancellable", message: "the turn is running", status: 409, turn: { id: "tn_b", status: "running" } } } });
    expect((await log.stub.inbox()).entries).toEqual([]);
  });

  it("with wait: the entry's outcome after the log's own drain, the one path to the machine", async () => {
    const log = await openLog();
    log.fakes.drain = async (instance) => {
      for (const entry of (await instance.inbox()).entries) await instance.delivered(entry.id, { ok: true, result: { turn: { id: entry.id } } });
    };
    expect(await log.stub.accept(member(), turn("tn_w"), { wait: true })).toEqual({ ok: true, id: "tn_w", duplicate: false, outcome: { state: "delivered", result: { turn: { id: "tn_w" } } } });
    // One drain call for the write, from the log alone.
    expect(log.fakes.drains).toEqual([MACHINE]);
    // The machine is waking: the drain is its now, and the entry still waits.
    log.fakes.drain = async () => undefined;
    expect(await log.stub.accept(member(), turn("tn_x"), { wait: true })).toMatchObject({ ok: true, outcome: { state: "waiting" } });
  });

  it("with wait, a duplicate of a waiting entry asks the drain again (Org owed the first turn before the machine had the session)", async () => {
    const log = await openLog();
    log.fakes.drain = async () => undefined;
    expect(await log.stub.accept(platform, turn("tn_f"))).toMatchObject({ ok: true, outcome: { state: "waiting" } });
    const before = log.fakes.drains.length;
    log.fakes.drain = async (instance) => {
      for (const entry of (await instance.inbox()).entries) await instance.delivered(entry.id, { ok: true, result: { turn: { id: entry.id } } });
    };
    expect(await log.stub.accept(member(), turn("tn_f"), { wait: true })).toEqual({ ok: true, id: "tn_f", duplicate: true, outcome: { state: "delivered", result: { turn: { id: "tn_f" } } } });
    expect(log.fakes.drains.length).toBeGreaterThan(before);
  });

  it(`refuses the entry after ${INBOX_MAX_WAITING} waiting, and takes one again when one is delivered`, async () => {
    const log = await openLog();
    for (let i = 0; i < INBOX_MAX_WAITING; i++) expect(await log.stub.accept(member(), turn(`tn_${i}`))).toMatchObject({ ok: true });
    expect(await log.stub.accept(member(), turn("tn_more"))).toEqual({ ok: false, code: "inbox_full" });
    // A duplicate of a waiting entry is still answered.
    expect(await log.stub.accept(member(), turn("tn_3"))).toMatchObject({ ok: true, duplicate: true });
    await log.stub.delivered("tn_0", { ok: true });
    expect(await log.stub.accept(member(), turn("tn_more"))).toMatchObject({ ok: true, duplicate: false });
  });

  describe("turns no person is in", () => {
    const PARENT = { id: "cs_parent", name: null, via: "agent", client: null } as unknown as Actor;
    const PERSON = { id: MATE_ID, name: "Mate", via: "app", client: null } as unknown as Actor;
    const open = async () => {
      const log = await openLog({ access: accessOf({ writers: ["agent:cs_parent", `user:${MATE_ID}`] }) });
      let seq = 0;
      let ids = 0;
      const append = (...events: [type: string, turnId: string, data?: unknown, actor?: Actor][]) => log.stub.append(log.identity, 1, events.map(([type, id, data = {}, actor]) => log.ev(++seq, type, id, data, actor ?? null)));
      return {
        log,
        append,
        /** A turn runs to its end. */
        run: async (end: [type: string, data?: unknown], actor = PARENT) => {
          const id = `tn_run${++ids}`;
          await append(["message.received", id, { text: "go" }, actor], ["turn.started", id], [end[0], id, end[1]]);
        },
        send: (p: Parameters<typeof log.stub.accept>[0]) => log.stub.accept(p, turn(`tn_send${++ids}`)),
        unread: async () => ((await log.stub.summary(undefined, member())) as unknown as { summary: { lastAgentSeq: number } }).summary.lastAgentSeq,
      };
    };
    const full = { ok: false, code: "agent_turns", until: null };
    const counts = (t: Awaited<ReturnType<typeof open>>) => t.log.inside((_, state) => state.storage.sql.exec("SELECT agent_turns AS spoke, COALESCE(agent_day_turns, 0) AS today FROM meta").toArray()[0]);
    const spoke: [string, unknown] = ["turn.completed", { text: "News." }];
    const quiet: [string, unknown] = ["turn.completed", { text: "<no-reply/>", silent: true }];

    it(`are refused once ${UNATTENDED_TURNS_MAX} spoke since a person's word, and Org hears of an agent's`, async () => {
      const t = await open();
      for (let i = 1; i < UNATTENDED_TURNS_MAX; i++) await t.run(spoke);
      for (let i = 0; i < 5; i++) await t.run(quiet);
      // Accepted before the count is full: it stays accepted.
      expect(await t.send(agent("cs_parent"))).toMatchObject({ ok: true });
      await t.run(["turn.failed", { error: { code: "x", message: "y" } }]);
      expect(await t.send(platform)).toEqual(full);
      await t.log.flush();
      expect(t.log.fakes.unattended).toEqual([]);
      expect(await t.send(agent("cs_parent"))).toEqual(full);
      await t.log.flush();
      expect(t.log.fakes.unattended).toEqual([t.log.sessionId]);
      // Not a turn: not refused.
      expect(await t.log.stub.accept(agent("cs_parent"), { id: "ak_1", kind: "answer", body: {} })).toMatchObject({ ok: true });
      expect(await t.send(member(MATE_ID))).toMatchObject({ ok: true });
      expect(await t.send(agent("cs_parent"))).toMatchObject({ ok: true });
    });

    it(`are refused once ${UNATTENDED_DAY_MAX} were taken in a day, whatever became of them, until the day ends or a person attends`, async () => {
      const t = await open();
      // Steered into a running turn, or refused on delivery: each counts, though no turn of its own ends.
      expect(await t.log.stub.accept(platform, { id: "tn_steer", kind: "turn", body: { input: "Noted", ifBusy: "steer" } })).toMatchObject({ ok: true });
      expect(await t.log.stub.accept(platform, { id: "tn_steer", kind: "turn", body: { input: "Noted", ifBusy: "steer" } })).toMatchObject({ ok: true, duplicate: true });
      expect(await counts(t)).toEqual({ spoke: 0, today: 1 });
      expect(await t.log.stub.accept(platform, turn("tn_refused"))).toMatchObject({ ok: true });
      await t.log.stub.delivered("tn_refused", { ok: false, code: "turn_running", message: "busy" });
      expect(await counts(t)).toEqual({ spoke: 0, today: 2 });
      await t.log.inside(async (log) => {
        for (let i = 2; i < UNATTENDED_DAY_MAX; i++) {
          await log.accept(platform, turn(`tn_day${i}`));
          await log.delivered(`tn_day${i}`, { ok: false, code: "turn_running", message: "busy" });
        }
      });
      const until = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000;
      expect(await t.send(platform)).toEqual({ ...full, until });
      expect(await t.log.stub.refusing()).toEqual({ until });
      await t.log.stub.attended();
      expect(await t.log.stub.refusing()).toBeNull();
      expect(await t.send(platform)).toMatchObject({ ok: true });
    });

    it("are counted by day afresh each day, while those that spoke wait for a person", () => {
      const day = 86_400_000;
      const quietDay: Unattended = { turns: 1, day: 0, dayTurns: UNATTENDED_DAY_MAX };
      expect([refusing(quietDay, day - 1), refusing(quietDay, day)]).toEqual([{ until: day }, null]);
      expect(takenUnattended(quietDay, day)).toEqual({ turns: 1, day: 1, dayTurns: 1 });
      expect(refusing({ turns: UNATTENDED_TURNS_MAX, day: 0, dayTurns: 30 }, 5 * day)).toEqual({ until: null });
    });

    it("the harness began itself count for the day alone, and those cut short for neither", async () => {
      const t = await open();
      await t.append(["turn.started", "tn_h", { trigger: "subagent" }], ["turn.completed", "tn_h", { text: "It ended." }]);
      expect(await counts(t)).toEqual({ spoke: 0, today: 1 });
      const read = await t.unread();
      await t.run(["turn.cancelled", {}]);
      expect(await counts(t)).toEqual({ spoke: 0, today: 1 });
      expect(await t.unread()).toBe(read);
    });

    it("have a person in them once one answers what they ask, which is news", async () => {
      const t = await open();
      const ask = { id: "ak_1", type: "approval", turnId: "tn_a", status: "open" };
      await t.append(["message.received", "tn_a", { text: "go" }, PARENT], ["turn.started", "tn_a"], ["ask.opened", "tn_a", { ask }]);
      expect(await t.unread()).toBe(3);
      await t.append(["message.completed", "tn_a", { text: "Waiting." }]);
      expect(await t.unread()).toBe(3);
      await t.append(["ask.closed", "tn_a", { ask: { ...ask, status: "answered" } }, PERSON], ["message.completed", "tn_a", { text: "Thanks." }]);
      expect(await t.unread()).toBe(6);
      await t.append(["turn.completed", "tn_a", { text: "Done." }]);
      expect(await counts(t)).toEqual({ spoke: 0, today: 0 });
      // The answer itself is a person here.
      await t.run(spoke);
      expect(await counts(t)).toMatchObject({ spoke: 1 });
      expect(await t.log.stub.accept(member(MATE_ID), { id: "ak_2", kind: "answer", body: {} })).toMatchObject({ ok: true });
      expect(await counts(t)).toEqual({ spoke: 0, today: 0 });
    });

    it("are told apart the same when a new epoch folds the log again", async () => {
      const t = await open();
      expect(await t.log.stub.accept(platform, { ...turn("tn_a"), cause: "platform:began" })).toMatchObject({ ok: true });
      const system = { id: "platform", name: null, via: "platform", client: null } as unknown as Actor;
      await t.append(["message.received", "tn_a", { input: "go" }, system], ["turn.started", "tn_a"], ["message.completed", "tn_a", { text: "Hello." }]);
      expect(await t.unread()).toBe(3);
      await t.log.inside((_, state) => state.storage.sql.exec("DELETE FROM inbox"));
      await t.log.stub.append(t.log.identity, 2, [t.log.ev(4, "x.y", null, {})]);
      expect(await t.unread()).toBe(3);
    });

    it("are counted once when a new epoch writes their end again, and not when a person wrote into them", async () => {
      const t = await open();
      await t.append(["message.received", "tn_a", { text: "go" }, PARENT], ["turn.started", "tn_a"], ["turn.completed", "tn_a", { text: "News." }]);
      expect(await counts(t)).toEqual({ spoke: 1, today: 0 });
      await t.log.stub.append(t.log.identity, 2, [t.log.ev(3, "turn.completed", "tn_a", { text: "News." })]);
      expect(await counts(t)).toEqual({ spoke: 1, today: 0 });
      await t.log.stub.append(t.log.identity, 2, [
        t.log.ev(4, "message.received", "tn_b", { text: "go" }, PARENT),
        t.log.ev(5, "turn.started", "tn_b", {}),
        t.log.ev(6, "message.received", "tn_b", { input: "wait", delivery: "steered" }, PERSON),
        t.log.ev(7, "turn.completed", "tn_b", { text: "Yes." }),
      ]);
      expect(await counts(t)).toEqual({ spoke: 1, today: 0 });
    });

    it("are news only at their end, and not when it was silent", async () => {
      const t = await open();
      await t.append(["message.received", "tn_a", { text: "hi" }, PERSON], ["turn.started", "tn_a"], ["message.completed", "tn_a", { text: "Hello." }]);
      expect(await t.unread()).toBe(3);
      await t.append(["turn.completed", "tn_a", { text: "Hello." }]);
      await t.append(["message.received", "tn_b", { text: "report" }, PARENT], ["turn.started", "tn_b"], ["message.completed", "tn_b", { text: "Noted." }]);
      expect(await t.unread()).toBe(4);
      await t.append(["turn.completed", "tn_b", { text: "<no-reply/>", silent: true }]);
      expect(await t.unread()).toBe(4);
      await t.run(spoke);
      expect(await t.unread()).toBe(11);
    });
  });
});

describe("inbox", () => {
  it("lists the waiting entries in order, with who sent them and where the log is", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, [log.ev(1, "x.y", null, {}), log.ev(2, "x.y", null, {})]);
    await log.stub.accept(member(), { ...turn("tn_a"), trace: "00-abc-def-01" });
    await log.stub.accept(platform, { id: "in_b", kind: "interrupt", body: { turnId: "tn_a" } });
    await log.stub.accept(member(MATE_ID, { via: "slack" }), turn("tn_c"));
    await log.stub.delivered("in_b", { ok: true });
    const inbox = await log.stub.inbox();
    expect(inbox).toMatchObject({ epoch: 1, lastSeq: 2 });
    expect(inbox.entries.map((e) => e.id)).toEqual(["tn_a", "tn_c"]);
    expect(inbox.entries[0]).toEqual({
      id: "tn_a",
      kind: "turn",
      body: { input: "hello" },
      by: "user:usr_owner00000001",
      actor: { subject: "usr_owner00000001", kind: "member", via: "app", admin: false },
      trace: "00-abc-def-01",
      at: expect.any(Number),
      surfaceId: await surfaceIdFor(log.sessionId, "app"),
    });
    expect(inbox.entries[1]).toMatchObject({ by: `user:${MATE_ID}`, actor: { via: "slack" }, trace: null });
  });

  it("drops a refused entry when a dismiss names it, and done entries after 24 h", async () => {
    const log = await openLog();
    await log.stub.accept(member(), turn("tn_a"));
    await log.stub.accept(member(), turn("tn_b"));
    await log.stub.delivered("tn_b", { ok: true });
    await log.stub.delivered("tn_a", { ok: false, code: "queue_full", message: "The queue is full." });
    const states = () => log.inside((_, state) => state.storage.sql.exec<{ id: string; state: string }>("SELECT id, state FROM inbox ORDER BY n").toArray());
    expect(await states()).toEqual([{ id: "tn_a", state: "refused" }, { id: "tn_b", state: "delivered" }]);
    // The dismiss is done at once: nothing of it goes to the host.
    expect(await log.stub.accept(member(), { id: "ds_1", kind: "dismiss", body: { entryId: "tn_a" } })).toMatchObject({ ok: true, duplicate: false });
    expect(await states()).toEqual([{ id: "tn_b", state: "delivered" }, { id: "ds_1", state: "delivered" }]);
    expect((await log.stub.inbox()).entries).toEqual([]);
    // 24 h on, the sweep removes what is done.
    await log.inside(async (instance, state) => {
      state.storage.sql.exec("UPDATE inbox SET done_at = done_at - ?", INBOX_KEEP_MS + 1);
      state.storage.sql.exec("UPDATE _alarm SET at = 0 WHERE purpose = 'sweep'");
      await instance.alarm();
    });
    expect(await states()).toEqual([]);
  });

  it("drops a person's refused turns when a later turn of theirs is taken on, and no one else's", async () => {
    const log = await openLog();
    await log.stub.accept(member(), turn("tn_a"));
    await log.stub.accept(member(MATE_ID), turn("tn_m"));
    await log.stub.delivered("tn_a", { ok: false, code: "unavailable", message: "The agent could not be started." });
    await log.stub.delivered("tn_m", { ok: false, code: "unavailable", message: "The agent could not be started." });
    await log.stub.accept(member(), turn("tn_b"));
    await log.stub.delivered("tn_b", { ok: false, code: "unavailable", message: "The agent could not be started." });
    await log.stub.accept(member(), turn("tn_c"));
    await log.stub.delivered("tn_c", { ok: true });
    const states = () => log.inside((_, state) => state.storage.sql.exec<{ id: string; state: string }>("SELECT id, state FROM inbox ORDER BY n").toArray());
    expect(await states()).toEqual([{ id: "tn_m", state: "refused" }, { id: "tn_c", state: "delivered" }]);
  });

  it("drops the refused turns of agents and the platform when any later turn is taken on (work 207)", async () => {
    const log = await openLog({ access: accessOf({ writers: ["agent:cs_parent", `user:${MATE_ID}`] }) });
    await log.stub.accept(agent("cs_parent"), turn("tn_a"));
    await log.stub.accept(platform, turn("tn_p"));
    await log.stub.accept(member(MATE_ID), turn("tn_m"));
    await log.stub.delivered("tn_a", { ok: false, code: "unavailable", message: "The agent could not be started." });
    await log.stub.delivered("tn_p", { ok: false, code: "unavailable", message: "The agent could not be started." });
    await log.stub.delivered("tn_m", { ok: false, code: "unavailable", message: "The agent could not be started." });
    await log.stub.accept(agent("cs_parent"), turn("tn_b"));
    await log.stub.delivered("tn_b", { ok: true });
    const states = () => log.inside((_, state) => state.storage.sql.exec<{ id: string; state: string }>("SELECT id, state FROM inbox ORDER BY n").toArray());
    // The person's own refused message stays until they send again.
    expect(await states()).toEqual([{ id: "tn_m", state: "refused" }, { id: "tn_b", state: "delivered" }]);
  });
});

describe("the owed drain", () => {
  it("is sent to the session's machine at once, and owed until the machine takes it", async () => {
    const log = await openLog({ drain: () => Promise.reject(new Error("machine unreachable")) });
    const owes = () => log.inside((_, state) => state.storage.sql.exec("SELECT 1 FROM _owed WHERE key = 'drain'").toArray().length);
    await log.stub.accept(member(), turn("tn_a"));
    await log.flush(Date.now());
    expect(log.fakes.drains).toEqual([MACHINE]);
    // Refused: still owed, and sent again when due.
    expect(await owes()).toBe(1);
    await log.flush();
    expect(log.fakes.drains.length).toBe(2);
    expect(await owes()).toBe(1);
    // The machine takes it (it owes the delivery from then on): owed here no more.
    log.fakes.drain = async () => undefined;
    await log.flush();
    expect(await owes()).toBe(0);
    const sent = log.fakes.drains.length;
    await log.flush();
    expect(log.fakes.drains.length).toBe(sent);
  });

  it("sends nothing when the host reported the last entry by itself", async () => {
    const log = await openLog({ drain: () => Promise.reject(new Error("machine unreachable")) });
    await log.stub.accept(member(), turn("tn_a"));
    await log.flush(Date.now());
    await log.stub.delivered("tn_a", { ok: true });
    const sent = log.fakes.drains.length;
    await log.flush();
    expect(log.fakes.drains.length).toBe(sent);
    expect(await log.inside((_, state) => state.storage.sql.exec("SELECT 1 FROM _owed WHERE key = 'drain'").toArray().length)).toBe(0);
  });
});
