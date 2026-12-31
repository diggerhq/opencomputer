import { describe, expect, it, vi } from "vitest";

import { HANDUP_CAUSE, INBOX_MAX_WAITING } from "../src/actors/session-log/contract.js";
import { INBOX_KEEP_MS, REFUSED_WAIT_MS } from "../src/actors/session-log/durable-object.js";
import { surfaceIdFor } from "../src/ids/surface-ids.js";
import { accessOf, agent, MACHINE, MATE_ID, member, openLog, OWNER_ID, platform } from "./session-log-kit.js";
import type { Actor } from "../src/api-objects/objects.js";

/** Tracks and threads, spec 36.2 and 40.2: the log's access, its inbox, and the drain it owes its machine. */

const turn = (id: string, input = "hello") => ({ id, kind: "turn" as const, body: { input } });

describe("a Slack message delivered twice", () => {
  const slack = member(OWNER_ID, { via: "slack" });
  const said = (input: string, named?: object) => ({ id: "tn_s", kind: "turn" as const, body: { input, slack: { userId: "U1", ts: "1.2", files: [], mentioned: true, context: [], linked: [], ...(named ? { named } : {}) } } });

  it("is one turn whatever Slack called its people each time, and another message is not it", async () => {
    const log = await openLog();
    expect(await log.stub.accept(slack, said("hello"))).toMatchObject({ ok: true });
    expect(await log.stub.accept(slack, said("hello", { people: { U1: "Ada" }, where: "#eng" }))).toMatchObject({ ok: true, duplicate: true });
    expect(await log.stub.accept(slack, said("other", { people: {}, where: "#eng" }))).toEqual({ ok: false, code: "idempotency_conflict" });
  });
});

describe("a sender's name", () => {
  it("rides on the entry's actor, and a retry without it is the same turn", async () => {
    const log = await openLog();
    expect(await log.stub.accept(member(MATE_ID), { ...turn("tn_n"), name: "Ada Lovelace" })).toMatchObject({ ok: true, duplicate: false });
    expect(await log.stub.accept(member(MATE_ID), turn("tn_n"))).toMatchObject({ ok: true, duplicate: true });
    expect((await log.stub.inbox()).entries[0]!.actor).toMatchObject({ subject: MATE_ID, name: "Ada Lovelace" });
  });
});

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

  it("refuses a person's turn at a bot's own thread from the access it stores, and not one it already took (design 028 4.1)", async () => {
    const log = await openLog();
    expect(await log.stub.accept(member(), turn("tn_before"))).toMatchObject({ ok: true });
    await log.stub.setAccess(accessOf({ revision: 2, bot: true }));
    // Read back from the table, as after the object slept: what it stored is what it judges by.
    const stored = await log.inside((_instance, state) => state.storage.sql.exec("SELECT bot FROM access").toArray());
    expect(stored).toEqual([{ bot: 1 }]);
    const refused = { ok: false, code: "refused", reason: "use_conversation" };
    expect(await log.stub.accept(member(), turn("tn_a"))).toEqual(refused);
    expect(await log.stub.accept(member(MATE_ID), turn("tn_b"))).toEqual(refused);
    // A resend of the turn taken before it was a bot is answered as taken.
    expect(await log.stub.accept(member(), turn("tn_before"))).toMatchObject({ ok: true, duplicate: true });
    // Its own agent and the platform still write there; a person's answer to an ask is not a turn.
    expect(await log.stub.accept(platform, turn("tn_p"))).toMatchObject({ ok: true });
    expect(log.fakes.accessReads).toBe(1);
    // A thread again: a newer access without the mark, and it takes a person's turn.
    await log.stub.setAccess(accessOf({ revision: 3 }));
    expect(await log.stub.accept(member(), turn("tn_a"))).toMatchObject({ ok: true });
    // An access held before it became a bot is replaced by the one that says so.
    await log.stub.setAccess(accessOf({ revision: 4, bot: true }));
    expect(await log.stub.accept(member(), turn("tn_c"))).toEqual(refused);
  });

  it("judges a turn by the access it holds when it takes it, not the one it read before (design 028 4.1)", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, []);
    // Org says it is a bot while the turn is between its first check and its write.
    const during = (id: string, access: ReturnType<typeof accessOf>) =>
      log.inside(async (instance) => {
        const taken = instance.accept(member(), turn(id));
        await instance.setAccess(access);
        return taken;
      });
    const late = await during("tn_a", accessOf({ revision: 2, bot: true }));
    expect(late).toEqual({ ok: false, code: "refused", reason: "use_conversation" });
    // And that this person no longer writes here.
    await log.stub.setAccess(accessOf({ revision: 3 }));
    const shut = await during("tn_b", accessOf({ revision: 4, writers: [`user:${MATE_ID}`] }));
    expect(shut).toEqual({ ok: false, code: "forbidden" });
  });

  it("refuses a person at a thread that was a bot until Org's word that it is none lands, then takes the turn", async () => {
    const log = await openLog({ access: accessOf({ bot: true }) });
    expect(await log.stub.accept(member(), turn("tn_a"))).toEqual({ ok: false, code: "refused", reason: "use_conversation" });
    await log.stub.setAccess(accessOf({ revision: 2 }));
    expect(await log.stub.accept(member(), turn("tn_a"))).toMatchObject({ ok: true });
  });

  it("holds a bot's mark learned from Org's access read", async () => {
    const log = await openLog({ access: accessOf({ bot: true }) });
    expect(await log.stub.accept(member(), turn("tn_a"))).toEqual({ ok: false, code: "refused", reason: "use_conversation" });
    expect(await log.stub.accept(member(), turn("tn_a"))).toEqual({ ok: false, code: "refused", reason: "use_conversation" });
    expect(log.fakes.accessReads).toBe(1);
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

  it("answers a hand-up sent again under its id with other words as the one it holds, and no other entry so", async () => {
    const log = await openLog();
    const handUp = (input: string, cause: string = HANDUP_CAUSE) => ({ id: "hu_a", kind: "turn" as const, cause, body: { input } });
    await log.stub.accept(platform, handUp("first words"));
    await log.stub.delivered("hu_a", { ok: false, code: "queue_full", message: "full" });
    // The feed's text changed before the next try (a message withdrawn): the same hand-up, still refused, not a conflict.
    expect(await log.stub.accept(platform, handUp("other words"))).toMatchObject({ ok: true, id: "hu_a", duplicate: true, outcome: { state: "refused", error: { code: "queue_full" } } });
    const held = await log.inside((_, state) => state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox WHERE id = 'hu_a'").one().body);
    expect(held).toContain("first words");
    // Another cause under the same id is another entry's words.
    expect(await log.stub.accept(platform, handUp("other words", "platform:system"))).toEqual({ ok: false, code: "idempotency_conflict" });
    expect(await log.stub.accept(member(), { id: "hu_a", kind: "turn", body: { input: "other words" } })).toEqual({ ok: false, code: "idempotency_conflict" });
  });

  it("names the admission a hand-up was refused under, another when the id is taken anew", async () => {
    const log = await openLog();
    const handUp = { id: "hu_n", kind: "turn" as const, cause: HANDUP_CAUSE, body: { input: "words" } };
    const refusal = async () => {
      await log.stub.accept(platform, handUp);
      await log.stub.delivered("hu_n", { ok: false, code: "queue_full", message: "full" });
      const again = await log.stub.accept(platform, handUp);
      return again.ok && again.outcome.state === "refused" ? again.outcome.n : undefined;
    };
    const first = await refusal();
    expect(first).toEqual(expect.any(Number));
    expect(await log.stub.accept(platform, { id: "ds_1", kind: "dismiss", body: { entryId: "hu_n" } })).toMatchObject({ ok: true, outcome: { state: "delivered" } });
    expect(await refusal()).toBeGreaterThan(first!);
  });

  it("removes by the platform's dismiss the admission it names, and no later one of the same id", async () => {
    const log = await openLog();
    const handUp = { id: "hu_m", kind: "turn" as const, cause: HANDUP_CAUSE, body: { input: "words" } };
    const refused = async (code: string) => {
      await log.stub.accept(platform, handUp);
      await log.stub.delivered("hu_m", { ok: false, code, message: "" });
      const again = await log.stub.accept(platform, handUp);
      return again.ok && again.outcome.state === "refused" ? again.outcome.n! : -1;
    };
    const first = await refused("queue_full");
    // A later turn taken on clears it; the range is taken anew and refused for good, before the first's dismiss arrives.
    await log.stub.accept(platform, turn("tn_between"));
    await log.stub.delivered("tn_between", { ok: true });
    const second = await refused("invalid_request");
    expect(second).toBeGreaterThan(first);
    expect(await log.stub.accept(platform, { id: "ds_first", kind: "dismiss", body: { entryId: "hu_m", admission: first } })).toMatchObject({ ok: true, outcome: { state: "delivered" } });
    expect(await log.stub.accept(platform, handUp)).toMatchObject({ outcome: { state: "refused", error: { code: "invalid_request" }, n: second } });
    expect((await log.stub.inbox()).entries).toEqual([]);
    // The one it names goes.
    await log.stub.accept(platform, { id: "ds_second", kind: "dismiss", body: { entryId: "hu_m", admission: second } });
    expect(await log.stub.accept(platform, handUp)).toMatchObject({ duplicate: false, outcome: { state: "waiting" } });
  });

  it("takes the platform's dismiss of an entry that is gone as done, and sends the host nothing", async () => {
    const log = await openLog();
    await log.stub.accept(platform, { id: "hu_g", kind: "turn", cause: HANDUP_CAUSE, body: { input: "words" } });
    await log.stub.delivered("hu_g", { ok: false, code: "queue_full", message: "full" });
    // A later turn taken on clears the refused one (work 207), before Org's dismiss of it arrives.
    await log.stub.accept(platform, turn("tn_later"));
    await log.stub.delivered("tn_later", { ok: true });
    expect(await log.stub.accept(platform, { id: "ds_g", kind: "dismiss", body: { entryId: "hu_g" } })).toEqual({ ok: true, id: "ds_g", duplicate: false, outcome: { state: "delivered", result: null } });
    expect((await log.stub.inbox()).entries).toEqual([]);
    // A person's dismiss that names nothing held is the host's to answer, as before.
    expect(await log.stub.accept(member(), { id: "ds_p", kind: "dismiss", body: { entryId: "hu_g" } })).toMatchObject({ ok: true, outcome: { state: "waiting" } });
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
    const spoke: [string, unknown] = ["turn.completed", { text: "News." }];

    it("are not news when they are cut short", async () => {
      const t = await open();
      const read = await t.unread();
      await t.run(["turn.cancelled", {}]);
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
      expect(await t.log.stub.summary(undefined, member())).toMatchObject({ summary: { lastTurn: { id: "tn_b", silent: true } } });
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

  it("clears a refused entry when a dismiss names it, and drops done entries after 24 h", async () => {
    const log = await openLog();
    await log.stub.accept(member(), turn("tn_a"));
    await log.stub.accept(member(), turn("tn_b"));
    await log.stub.delivered("tn_b", { ok: true });
    await log.stub.delivered("tn_a", { ok: false, code: "queue_full", message: "The queue is full." });
    const states = () => log.inside((_, state) => state.storage.sql.exec<{ id: string; state: string }>("SELECT id, state FROM inbox ORDER BY n").toArray());
    expect(await states()).toEqual([{ id: "tn_a", state: "refused" }, { id: "tn_b", state: "delivered" }]);
    // The dismiss is done at once: nothing of it goes to the host.
    expect(await log.stub.accept(member(), { id: "ds_1", kind: "dismiss", body: { entryId: "tn_a" } })).toMatchObject({ ok: true, duplicate: false });
    expect(await states()).toEqual([{ id: "tn_a", state: "cleared" }, { id: "tn_b", state: "delivered" }, { id: "ds_1", state: "delivered" }]);
    expect((await log.stub.inbox()).entries).toEqual([]);
    // Sent again under its id, it is still the message that was refused, and is not taken a second time.
    expect(await log.stub.accept(member(), turn("tn_a"))).toMatchObject({ ok: true, duplicate: true, outcome: { state: "refused", error: { code: "queue_full" } } });
    expect((await log.stub.inbox()).entries).toEqual([]);
    // 24 h on, the sweep removes what is done.
    await log.inside(async (instance, state) => {
      state.storage.sql.exec("UPDATE inbox SET done_at = done_at - ?", INBOX_KEEP_MS + 1);
      state.storage.sql.exec("UPDATE _alarm SET at = 0 WHERE purpose = 'sweep'");
      await instance.alarm();
    });
    expect(await states()).toEqual([]);
  });

  it("clears a person's refused turns when a later turn of theirs is taken on, and no one else's", async () => {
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
    expect(await states()).toEqual([{ id: "tn_a", state: "cleared" }, { id: "tn_m", state: "refused" }, { id: "tn_b", state: "cleared" }, { id: "tn_c", state: "delivered" }]);
  });

  it("clears the refused turns of agents and the platform when any later turn is taken on (work 207)", async () => {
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
    expect(await states()).toEqual([{ id: "tn_a", state: "cleared" }, { id: "tn_p", state: "cleared" }, { id: "tn_m", state: "refused" }, { id: "tn_b", state: "delivered" }]);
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

describe("message progress, told to the Slack actor", () => {
  const slack = (over = {}) => member("slack:T1:U1", { via: "slack", ...over });
  const said = (log: Awaited<ReturnType<typeof openLog>>) => log.fakes.progress.map((p) => p.said);

  it("returns a turn start while its Slack progress call is still outstanding", async () => {
    const log = await openLog();
    await log.stub.accept(slack(), turn("tn_a"));
    let finish: (() => void) | undefined;
    await log.inside((instance) => {
      instance.peers.slack = () => ({ progress: () => new Promise<void>((resolve) => { finish = resolve; }) });
    });
    await log.stub.append(log.identity, 1, [log.ev(1, "turn.started", "tn_a", {})]);
    await log.inside(() => {
      expect(finish).toBeDefined();
      finish!();
    });
    await log.flush();
  });

  it("says once an append, in order, what became of the messages", async () => {
    const log = await openLog();
    await log.stub.accept(slack(), turn("tn_a"));
    const first = [
      log.ev(1, "message.received", "tn_a", { text: "go", delivery: "now" }),
      log.ev(2, "turn.started", "tn_a", {}),
      log.ev(3, "message.received", "tn_a", { text: "also", delivery: "steered", messageId: "tn_b" }),
      log.ev(4, "message.received", "tn_c", { text: "then", delivery: "queued" }),
    ];
    await log.stub.append(log.identity, 1, first);
    // The host sends what it has no answer for again.
    await log.stub.append(log.identity, 1, first);
    await log.stub.append(log.identity, 1, [log.ev(5, "turn.steered", "tn_a", { messageSeq: 3 }), log.ev(6, "message.withdrawn", "tn_c", { messageSeq: 4, messageId: "tn_c" })]);
    await log.stub.append(log.identity, 1, [log.ev(7, "message.completed", "tn_a", { text: "Done." })]);
    await log.flush();
    expect(said(log)).toEqual([
      [{ is: "began", turnId: "tn_a", seq: 2 }, { is: "steered", id: "tn_b", messageSeq: 3, turnId: "tn_a" }, { is: "queued", id: "tn_c" }],
      [{ is: "read", messageSeq: 3 }, { is: "over", id: "tn_c" }],
    ]);
    expect(log.fakes.progress[0]!.sessionId).toBe(log.sessionId);
  });

  it("says that a message which answered a prompt starts no turn", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, []);
    await log.stub.accept(slack(), turn("tn_a", "2"));
    await log.stub.delivered("tn_a", { ok: true, result: { delivery: "none" } });
    await log.flush();
    expect(said(log)).toEqual([[{ is: "over", id: "tn_a" }]]);
  });

  it("retires a queued turn cancelled before start and a refused entry exactly once", async () => {
    const log = await openLog();
    await log.stub.accept(slack(), turn("tn_a"));
    await log.stub.append(log.identity, 1, [log.ev(1, "turn.cancelled", "tn_q", { reason: "withdrawn", forced: false, input: "later", text: null })]);
    for (let i = 0; i < 2; i++) await log.stub.delivered("tn_a", { ok: false, code: "computer_unavailable", message: "Unavailable" });
    await log.flush();
    expect(said(log).flat()).toEqual([{ is: "ended", turnId: "tn_q", cut: true }, { is: "over", id: "tn_a", refused: "computer_unavailable" }]);
  });

  it("says nothing of a session nobody wrote to from Slack", async () => {
    const log = await openLog();
    await log.stub.accept(member(), turn("tn_a"));
    await log.stub.append(log.identity, 1, [log.ev(1, "message.received", "tn_a", { text: "go" }), log.ev(2, "turn.started", "tn_a", {})]);
    await log.flush();
    expect(said(log)).toEqual([]);
  });

  describe("a turn its provider refused for credits", () => {
    const refusedEnd = { usage: null, refused: "credits" };
    const inbox = (log: Awaited<ReturnType<typeof openLog>>) =>
      log.inside((_instance, state) => state.storage.sql.exec<{ id: string; body: string; again_of: string | null }>("SELECT id, body, again_of FROM inbox ORDER BY n").toArray());
    const onPlatform = { ok: true as const, result: {}, platform: true as const };

    it("is told as refused in a person's own thread, and asked of nobody", async () => {
      const log = await openLog({ ownersPlan: true });
      await log.stub.accept(slack(), turn("tn_a"));
      await log.stub.delivered("tn_a", { ok: true, result: {} });
      await log.stub.append(log.identity, 1, [log.ev(1, "turn.started", "tn_a", {}), log.ev(2, "turn.completed", "tn_a", refusedEnd)]);
      await log.flush();
      expect(said(log).flat()).toContainEqual({ is: "ended", turnId: "tn_a", refused: "insufficient_credits" });
      expect(log.fakes.refusals).toBe(0);
      expect(await inbox(log)).toHaveLength(1);
    });

    it("waits for the host's answer to its message, but not without end", async () => {
      const log = await openLog({ ownersPlan: true, access: accessOf({ published: true }) });
      await log.stub.accept(slack(), turn("tn_a"));
      const ended = () => said(log).flat().filter((one) => one.is === "ended");
      await log.stub.append(log.identity, 1, [log.ev(1, "turn.started", "tn_a", {}), log.ev(2, "turn.completed", "tn_a", refusedEnd)]);
      await log.flush();
      expect(ended()).toEqual([]);
      const later = Date.now() + REFUSED_WAIT_MS;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
      try {
        await log.flush(later + 120_000);
      } finally {
        clock.mockRestore();
      }
      expect(ended()).toEqual([{ is: "ended", turnId: "tn_a", refused: "insufficient_credits" }]);
      expect(log.fakes.refusals).toBe(0);
      // Nothing holds what comes after it.
      expect(await log.inside((_instance, state) => state.storage.sql.exec("SELECT 1 FROM _owed WHERE grp = 'progress'").toArray())).toEqual([]);
    });

    it("runs again for a published bot with every message it took in, once, and then ends refused", async () => {
      const log = await openLog({ ownersPlan: true, access: accessOf({ published: true }) });
      for (const id of ["tn_a", "tn_b", "tn_c"]) {
        await log.stub.accept(slack(), turn(id, id));
        await log.stub.delivered(id, onPlatform);
      }
      // `tn_b` is read by the first turn; `tn_c` is left unread, and starts the next, which has an id of its own.
      await log.stub.append(log.identity, 1, [
        log.ev(1, "turn.started", "tn_a", {}),
        log.ev(2, "message.received", "tn_a", { text: "b", delivery: "steered", messageId: "tn_b" }),
        log.ev(3, "turn.steered", "tn_a", { messageSeq: 2 }),
        log.ev(4, "message.received", "tn_a", { text: "c", delivery: "steered", messageId: "tn_c" }),
        log.ev(5, "turn.completed", "tn_a", refusedEnd),
        log.ev(6, "turn.started", "tn_own", {}),
        log.ev(7, "turn.completed", "tn_own", refusedEnd),
      ]);
      await log.flush();
      const rows = await inbox(log);
      expect(rows.slice(3).map((row) => [JSON.parse(row.body).input, row.again_of])).toEqual([["tn_a", "tn_a"], ["tn_b", "tn_a"], ["tn_c", "tn_own"]]);
      expect(said(log).flat().filter((one) => one.is === "ended")).toEqual([]);

      const again = rows[3]!.id;
      await log.stub.delivered(again, onPlatform);
      await log.stub.append(log.identity, 1, [log.ev(8, "turn.started", again, {}), log.ev(9, "turn.completed", again, refusedEnd)]);
      await log.flush();
      expect(log.fakes.refusals).toBe(2);
      expect(await inbox(log)).toHaveLength(6);
      expect(said(log).flat().filter((one) => one.is === "ended")).toEqual([{ is: "ended", turnId: again, refused: "insufficient_credits" }]);
    });
  });
});
