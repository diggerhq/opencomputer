import { describe, expect, it } from "vitest";

import type { Actor } from "../src/api-objects/objects.js";
import { SLOT_REFRESH_MS, SUMMARY_OCCURRENCES, SUMMARY_WORDS_BYTES } from "../src/actors/session-log/durable-object.js";
import { FEED_TEXT_CHARS } from "../src/actors/org/contract.js";
import { member, openLog, OWNER_ID, platform } from "./session-log-kit.js";

/** Tracks and threads, spec 35.2 and 40.3: the summary slot the log owes Org, and the occurrences that go with it. */

const OWNER: Actor = { id: OWNER_ID, name: "Owner", via: "opc", client: "opc/0.1.0" };
const T1 = "tn_4m8q2x7c1v9b";
const received = (input: string) => ({ input, ifBusy: "queue", delivery: "started", interruptedTurnIds: [] });
const started = { model: "claude-opus-5-5", effort: "high", mode: "default" };

type Log = Awaited<ReturnType<typeof openLog>>;
const revision = (log: Log) => log.inside((_, state) => state.storage.sql.exec<{ revision: number }>("SELECT revision FROM meta").one().revision);
const pending = (log: Log) => log.inside((_, state) => state.storage.sql.exec<{ seq: number; kind: string }>("SELECT seq, kind FROM occ_pending ORDER BY seq").toArray());
const owes = (log: Log) => log.inside((_, state) => state.storage.sql.exec("SELECT 1 FROM _owed WHERE key = 'summary'").toArray().length);
/** A running turn: seqs 1..4. */
const running = (log: Log) => [
  log.ev(1, "session.created", null, { title: "t", origin: { type: "opc", client: null, slack: null }, settings: started }, OWNER),
  log.ev(2, "session.status_changed", null, { from: null, to: "running" }),
  log.ev(3, "message.received", T1, received("first"), OWNER),
  log.ev(4, "turn.started", T1, started),
];

describe("the summary slot", () => {
  it("bumps the revision by the rules of 40.3, and not for any other append", async () => {
    const log = await openLog();
    await log.stub.accept(member(), { id: T1, kind: "turn", body: { input: "first" } });
    expect(await revision(log)).toBe(1);
    await log.stub.delivered(T1, { ok: true });
    expect(await revision(log)).toBe(2);
    // An occurrence, a status and a title.
    await log.stub.append(log.identity, 1, running(log));
    expect(await revision(log)).toBe(3);
    // A running turn's other events: nothing, until the slot is 30 s old.
    await log.stub.append(log.identity, 1, [log.ev(5, "tool.started", T1, { toolName: "Bash", callId: "c1", parentCallId: null, title: "x", input: {}, inputTruncated: false })]);
    await log.stub.append(log.identity, 1, [log.ev(6, "tool.completed", T1, { callId: "c1" })]);
    expect(await revision(log)).toBe(3);
    await log.inside((instance) => {
      (instance as unknown as { meta: { slotAt: number } }).meta.slotAt -= SLOT_REFRESH_MS + 1;
    });
    await log.stub.append(log.identity, 1, [log.ev(7, "x.y", T1, {})]);
    expect(await revision(log)).toBe(4);
    await log.stub.append(log.identity, 1, [log.ev(8, "x.y", T1, {})]);
    expect(await revision(log)).toBe(4);
    // The turn ends (an occurrence); after it nothing runs, so an old slot alone does not count.
    await log.stub.append(log.identity, 1, [log.ev(9, "message.completed", T1, { text: "Done.", parentCallId: null }), log.ev(10, "turn.completed", T1, { text: "Done." })]);
    expect(await revision(log)).toBe(5);
    await log.inside((instance) => {
      (instance as unknown as { meta: { slotAt: number } }).meta.slotAt -= SLOT_REFRESH_MS + 1;
    });
    await log.stub.append(log.identity, 1, [log.ev(11, "x.y", null, {})]);
    expect(await revision(log)).toBe(5);

    // Org holds the last revision, with what the appends since changed nothing of.
    await log.flush();
    const last = log.fakes.summaries.at(-1)!;
    expect(last).toMatchObject({ sessionId: log.sessionId, revision: 5, summary: { revision: 5, lastAgentSeq: 10, agentTitle: "t", title: "t", lastText: "Done.", inbox: [] } });
    expect(await owes(log)).toBe(0);
  });

  it("bumps the revision for a change of settings alone, so Org's row is not left on the old model", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, running(log));
    const before = await revision(log);
    await log.stub.append(log.identity, 1, [log.ev(5, "session.updated", null, { changes: { model: { from: "claude-opus-5-5", to: "claude-sonnet-5-5" } } }, OWNER)]);
    expect(await revision(log)).toBe(before + 1);
    await log.flush();
    expect(log.fakes.summaries.at(-1)!.summary.settings).toMatchObject({ model: "claude-sonnet-5-5", effort: "high" });
  });

  it("carries the inbox entries that wait or were refused", async () => {
    const log = await openLog();
    await log.stub.accept(member(), { id: "tn_a", kind: "turn", body: { input: "a".repeat(400) } });
    await log.stub.accept(member(), { id: "tn_b", kind: "turn", body: { input: "second" } });
    await log.stub.accept(member(), { id: "in_c", kind: "interrupt", body: {} });
    await log.stub.accept(member(), { id: "tn_d", kind: "turn", body: { input: "fourth" } });
    // tn_b taken on first: taken on after, it would clear the refused tn_a before it.
    await log.stub.delivered("tn_b", { ok: true });
    await log.stub.delivered("tn_a", { ok: false, code: "queue_full", message: "The queue is full." });
    await log.flush();
    const { summary } = log.fakes.summaries.at(-1)!;
    expect(summary.revision).toBe(6);
    expect(summary.inbox).toEqual([
      { id: "tn_a", kind: "turn", by: `user:${OWNER_ID}`, at: expect.any(String), text: "a".repeat(280), error: "queue_full", message: "The queue is full." },
      { id: "in_c", kind: "interrupt", by: `user:${OWNER_ID}`, at: expect.any(String), text: null, error: null, message: null },
      { id: "tn_d", kind: "turn", by: `user:${OWNER_ID}`, at: expect.any(String), text: "fourth", error: null, message: null },
    ]);
    // A dismiss naming the refused entry takes it out of the summary.
    await log.stub.accept(member(), { id: "ds_1", kind: "dismiss", body: { entryId: "tn_a" } });
    await log.flush();
    expect(log.fakes.summaries.at(-1)!.summary).toMatchObject({ revision: 7, inbox: [{ id: "in_c" }, { id: "tn_d" }] });
    // Its row goes with the day's sweep, which a reader does not hear of: they were told when it was cleared.
    await log.inside(async (instance, state) => {
      state.storage.sql.exec("UPDATE inbox SET done_at = 0 WHERE state != 'waiting'");
      state.storage.sql.exec("UPDATE _alarm SET at = 0 WHERE purpose = 'sweep'");
      await instance.alarm();
      expect(state.storage.sql.exec("SELECT id FROM inbox ORDER BY n").toArray()).toEqual([{ id: "in_c" }, { id: "tn_d" }]);
    });
    expect(await revision(log)).toBe(7);
  });

  it("says of a person's message why it came: an answer to one need keeps that cause, any other claim does not", async () => {
    const log = await openLog();
    await log.stub.accept(member(), { id: T1, kind: "turn", body: { input: "Postgres" }, cause: "answer:nd_0000000001" });
    await log.stub.append(log.identity, 1, running(log));
    await log.flush();
    expect(log.fakes.summaries.at(-1)!.occurrences).toMatchObject([{ kind: "message.received", cause: "answer:nd_0000000001" }]);
    const other = await openLog();
    await other.stub.accept(member(), { id: T1, kind: "turn", body: { input: "Postgres" }, cause: "platform:reply" });
    await other.stub.append(other.identity, 1, running(other));
    await other.flush();
    expect(other.fakes.summaries.at(-1)!.occurrences).toMatchObject([{ kind: "message.received", cause: "person" }]);
  });

  it("says at a turn's end what the platform woke it for, which Org's check-ins count by, also once its entry is swept", async () => {
    const log = await openLog();
    await log.stub.accept(platform, { id: T1, kind: "turn", body: { input: "Nothing has woken you" }, cause: "platform:check-in" });
    await log.stub.append(log.identity, 1, running(log));
    await log.inside((_, state) => void state.storage.sql.exec("DELETE FROM inbox WHERE id = ?", T1));
    await log.stub.append(log.identity, 1, [log.ev(5, "turn.completed", T1, { text: "" })]);
    await log.flush();
    expect(log.fakes.summaries.at(-1)!.occurrences.at(-1)).toMatchObject({ kind: "turn.completed", cause: "platform:check-in" });
  });

  it("is one owed call, replaced by a newer one, whose body is built when it is sent", async () => {
    const log = await openLog({
      orgAnswers: () => {
        throw new Error("Org is down");
      },
    });
    await log.stub.append(log.identity, 1, running(log));
    await log.stub.append(log.identity, 1, [log.ev(5, "turn.completed", T1, { text: "Done." })]);
    await log.flush(Date.now());
    expect(await revision(log)).toBe(2);
    expect(await log.inside((_, state) => state.storage.sql.exec("SELECT 1 FROM _owed WHERE grp = 'summary'").toArray().length)).toBe(1);
    expect(log.fakes.summaries).toEqual([]);
    log.fakes.orgAnswers = null;
    await log.flush();
    // One send, of the latest revision, with every occurrence since Org last answered.
    expect(log.fakes.summaries.length).toBe(1);
    expect(log.fakes.summaries[0]).toMatchObject({ revision: 2, summary: { lastSeq: 5, status: "running", activeTurnId: null } });
    expect(log.fakes.summaries[0]!.occurrences).toMatchObject([
      { epoch: 1, seq: 3, kind: "message.received", by: `user:${OWNER_ID}`, at: expect.any(Number), cause: null, turnId: expect.any(String), said: null },
      { epoch: 1, seq: 5, kind: "turn.completed", by: null, at: expect.any(Number), cause: null, turnId: expect.any(String), said: 1 },
    ]);
    expect(await owes(log)).toBe(0);
    expect(await pending(log)).toEqual([]);
  });

  it("says of a turn that ended silent that it said nothing", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, [...running(log), log.ev(5, "turn.completed", T1, { text: "Nothing new.", silent: true })]);
    await log.flush();
    expect(log.fakes.summaries.at(-1)!.occurrences.at(-1)).toMatchObject({ kind: "turn.completed", said: 0 });
  });

  it("keeps the occurrences and the call until Org answers that revision", async () => {
    // Org answers the revision it holds: an older one means it did not take this one.
    const log = await openLog({ orgAnswers: (pub) => pub.revision - 1 });
    await log.stub.append(log.identity, 1, running(log));
    await log.flush();
    expect(log.fakes.summaries.length).toBeGreaterThan(0);
    expect(await pending(log)).toEqual([{ seq: 3, kind: "message.received" }]);
    expect(await owes(log)).toBe(1);
    // A later revision while that one is owed: the next send carries both occurrences.
    await log.stub.append(log.identity, 1, [log.ev(5, "turn.failed", T1, { error: { code: "agent_failed", message: "x" } })]);
    log.fakes.orgAnswers = null;
    await log.flush();
    expect(log.fakes.summaries.at(-1)).toMatchObject({ revision: 2, occurrences: [{ seq: 3 }, { seq: 5, kind: "turn.failed" }] });
    expect(await pending(log)).toEqual([]);
    expect(await owes(log)).toBe(0);
    // Nothing owed: nothing more is sent.
    const sent = log.fakes.summaries.length;
    await log.flush();
    expect(log.fakes.summaries.length).toBe(sent);
  });

  it("sends again when the revision moved while Org was answering", async () => {
    const log = await openLog();
    let once = true;
    log.fakes.orgAnswers = async (pub, instance) => {
      // While this call is in flight, the log's summary changes again.
      if (once) {
        once = false;
        await instance.delivered("tn_a", { ok: true });
      }
      return pub.revision;
    };
    await log.stub.accept(member(), { id: "tn_a", kind: "turn", body: { input: "a" } });
    await log.flush();
    await log.flush();
    expect(log.fakes.summaries.map((s) => s.revision)).toEqual([1, 2]);
    expect(log.fakes.summaries.at(-1)!.summary.inbox).toEqual([]);
    expect(await owes(log)).toBe(0);
  });

  // Design 028 6.2: the words Org's feed of a bot is written from. They are a contract with Org's half, and what a
  // person said to a bot rests on them (guarantee 4), hence the tests.
  describe("the words of an occurrence", () => {
    const AGENT: Actor = { id: "cs_0000000000000abc", name: null, via: "agent", client: null };
    const T2 = "tn_5n9r3y8d2w0c";
    const sent = async (log: Log) => {
      await log.flush();
      return log.fakes.summaries.flatMap((s) => s.occurrences);
    };

    it("carries a message's input and id, and at a turn's end what it said and that a person was in it", async () => {
      const log = await openLog();
      await log.stub.append(log.identity, 1, [
        ...running(log),
        log.ev(5, "message.received", T1, { ...received("and this"), delivery: "steered", messageId: "tn_steer" }, OWNER),
        log.ev(6, "turn.completed", T1, { text: "Done.\n\nBoth." }),
      ]);
      expect(await sent(log)).toMatchObject([
        { seq: 3, kind: "message.received", text: "first", truncated: 0, messageId: T1, personIn: null },
        { seq: 5, kind: "message.received", text: "and this", messageId: "tn_steer" },
        { seq: 6, kind: "turn.completed", text: "Done.\n\nBoth.", truncated: 0, personIn: 1, messageId: null },
      ]);
    });

    it("says no person was in a turn an agent caused, and one was once a person wrote into it", async () => {
      const log = await openLog();
      await log.stub.append(log.identity, 1, [
        log.ev(1, "message.received", T1, received("a report"), AGENT),
        log.ev(2, "turn.started", T1, started),
        log.ev(3, "turn.failed", T1, { error: { code: "agent_failed", message: "x" }, text: "Half." }),
        log.ev(4, "message.received", T2, received("another"), AGENT),
        log.ev(5, "turn.started", T2, started),
        log.ev(6, "message.received", T2, { ...received("wait"), delivery: "steered", messageId: "tn_wait" }, OWNER),
        log.ev(7, "turn.cancelled", T2, { reason: "interrupted", forced: false, input: null }),
      ]);
      expect((await sent(log)).filter((o) => o.kind.startsWith("turn."))).toMatchObject([
        { seq: 3, kind: "turn.failed", text: "Half.", personIn: 0 },
        { seq: 7, kind: "turn.cancelled", text: null, truncated: null, personIn: 1 },
      ]);
    });

    it("judges who was in a turn at its end, though the same append moves their unread message to the next turn", async () => {
      const log = await openLog();
      const T3 = "tn_6p0s4z9e3x1d";
      await log.stub.append(log.identity, 1, [
        log.ev(1, "message.received", T1, received("a report"), AGENT),
        log.ev(2, "turn.started", T1, started),
        log.ev(3, "message.received", T1, { ...received("unread"), delivery: "steered", messageId: "tn_unread" }, OWNER),
        log.ev(4, "turn.completed", T1, { text: "Noted." }),
        log.ev(5, "turn.started", T3, started),
        log.ev(6, "turn.completed", T3, { text: "Now read." }),
      ]);
      expect((await sent(log)).filter((o) => o.kind === "turn.completed")).toMatchObject([
        { seq: 4, personIn: 1 },
        { seq: 6, personIn: 1 },
      ]);
    });

    it("tells Org of a message taken back, by its id", async () => {
      const log = await openLog();
      await log.stub.append(log.identity, 1, [
        ...running(log),
        log.ev(5, "message.received", T1, { ...received("oops"), delivery: "steered", messageId: "tn_oops" }, OWNER),
        log.ev(6, "message.withdrawn", T1, { messageSeq: 5, messageId: "tn_oops" }, OWNER),
      ]);
      expect((await sent(log)).at(-1)).toMatchObject({ seq: 6, kind: "message.withdrawn", messageId: "tn_oops", text: null });
    });

    it("carries an ask as the log folds it", async () => {
      const log = await openLog();
      const ask = { id: "ak_1", kind: "question", status: "open", question: { text: "Which?" } };
      await log.stub.append(log.identity, 1, [...running(log), log.ev(5, "ask.opened", T1, { ask })]);
      const o = (await sent(log)).at(-1)!;
      expect(o).toMatchObject({ seq: 5, kind: "ask.opened", truncated: 0 });
      expect(JSON.parse(o.ask!)).toMatchObject({ id: "ak_1", sessionId: log.sessionId, turnId: T1, status: "open", question: { text: "Which?" } });
    });

    it("cuts text longer than the feed carries and says so", async () => {
      const log = await openLog();
      await log.stub.append(log.identity, 1, [...running(log), log.ev(5, "turn.completed", T1, { text: "x".repeat(FEED_TEXT_CHARS + 1) })]);
      const o = (await sent(log)).at(-1)!;
      expect(o.text).toHaveLength(FEED_TEXT_CHARS);
      expect(o.truncated).toBe(1);
    });

    it("sends more occurrences than one summary carries in several, however short their words", async () => {
      const log = await openLog();
      const turns = SUMMARY_OCCURRENCES + 20;
      const events = running(log);
      let seq = 4;
      events.push(log.ev(++seq, "turn.completed", T1, { text: "ok" }));
      for (let i = 1; i < turns; i++) {
        const id = `tn_rows${String(i).padStart(6, "0")}`;
        events.push(log.ev(++seq, "message.received", id, received("next"), OWNER), log.ev(++seq, "turn.started", id, started), log.ev(++seq, "turn.completed", id, { text: "ok" }));
      }
      for (let i = 0; i < events.length; i += 400) await log.stub.append(log.identity, 1, events.slice(i, i + 400));
      await log.flush();
      for (const s of log.fakes.summaries) expect(s.occurrences.length).toBeLessThanOrEqual(SUMMARY_OCCURRENCES);
      const seqs = log.fakes.summaries.flatMap((s) => s.occurrences.map((o) => o.seq));
      expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
      expect(seqs).toHaveLength(turns * 2);
      expect(await pending(log)).toEqual([]);
      expect(await owes(log)).toBe(0);
    });

    it("cuts a message's text between characters, never inside one", async () => {
      const log = await openLog();
      // The cut falls inside a surrogate pair.
      const text = "x".repeat(FEED_TEXT_CHARS - 1) + "😀 and more";
      await log.stub.append(log.identity, 1, [...running(log), log.ev(5, "turn.completed", T1, { text })]);
      const o = (await sent(log)).at(-1)!;
      expect(o.text).toBe("x".repeat(FEED_TEXT_CHARS - 1));
      expect(o.truncated).toBe(1);
    });

    it("counts the words that begin with a NUL, which SQL's length of text would count as none", async () => {
      const log = await openLog();
      const long = "\u0000" + "y".repeat(FEED_TEXT_CHARS - 1);
      const turns = Math.ceil(SUMMARY_WORDS_BYTES / FEED_TEXT_CHARS) + 2;
      const events = running(log);
      let seq = 4;
      events.push(log.ev(++seq, "turn.completed", T1, { text: long }));
      for (let i = 1; i < turns; i++) {
        const id = `tn_nul${String(i).padStart(7, "0")}`;
        events.push(log.ev(++seq, "message.received", id, received("next"), OWNER), log.ev(++seq, "turn.started", id, started), log.ev(++seq, "turn.completed", id, { text: long }));
      }
      await log.stub.append(log.identity, 1, events);
      await log.flush();
      expect(log.fakes.summaries.length).toBeGreaterThan(1);
      for (const s of log.fakes.summaries) expect(s.occurrences.reduce((n, o) => n + (o.text?.length ?? 0), 0)).toBeLessThanOrEqual(SUMMARY_WORDS_BYTES);
      expect(log.fakes.summaries.flatMap((s) => s.occurrences).filter((o) => o.text === long)).toHaveLength(turns);
    });

    it("sends more words than one summary carries in several, in order, each under a revision of its own", async () => {
      const log = await openLog();
      const long = "y".repeat(FEED_TEXT_CHARS);
      const turns = Math.ceil(SUMMARY_WORDS_BYTES / FEED_TEXT_CHARS) + 2;
      const events = running(log);
      let seq = 4;
      events.push(log.ev(++seq, "turn.completed", T1, { text: long }));
      for (let i = 1; i < turns; i++) {
        const id = `tn_many${String(i).padStart(6, "0")}`;
        events.push(log.ev(++seq, "message.received", id, received("next"), OWNER), log.ev(++seq, "turn.started", id, started), log.ev(++seq, "turn.completed", id, { text: long }));
      }
      await log.stub.append(log.identity, 1, events);
      await log.flush();
      expect(log.fakes.summaries.length).toBeGreaterThan(1);
      const revisions = log.fakes.summaries.map((s) => s.revision);
      expect(new Set(revisions).size).toBe(revisions.length);
      for (const s of log.fakes.summaries) expect(s.occurrences.reduce((n, o) => n + (o.text?.length ?? 0), 0)).toBeLessThanOrEqual(SUMMARY_WORDS_BYTES);
      const seqs = log.fakes.summaries.flatMap((s) => s.occurrences.map((o) => o.seq));
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(seqs.filter((n, i) => seqs.indexOf(n) !== i)).toEqual([]);
      expect(log.fakes.summaries.flatMap((s) => s.occurrences).filter((o) => o.kind === "turn.completed")).toHaveLength(turns);
      expect(await pending(log)).toEqual([]);
      expect(await owes(log)).toBe(0);
    });
  });
});
