import { describe, expect, it } from "vitest";

import type { Actor, ApiEvent } from "../src/api-objects/objects.js";
import { SLOT_REFRESH_MS } from "../src/actors/session-log/durable-object.js";
import { foldEvents } from "../src/actors/session-log/memory-fold.js";
import type { FoldSummary } from "../src/actors/session-log/summary.js";
import { accessOf, agent, member, openLog, OWNER_ID, platform } from "./session-log-kit.js";

/**
 * Design 025 sections 8.5, 8.7, 8.8: `lastExchange` (the last line a person said and its reply), who
 * wrote a turn, and the host's keep-alive in `lastActiveAt`.
 */

const SESSION = "cs_7f3a9k2m4q8r1t6v";
const OTHER = "cs_1t6v7f3a9k2m4q8r";
const T1 = "tn_4m8q2x7c1v9b";
const T2 = "tn_9x2c7v1b4m8q";
const T3 = "tn_1b4m8q9x2c7v";
const OWNER: Actor = { id: OWNER_ID, name: "Owner", via: "opc", client: "opc/0.1.0" };
const AGENT: Actor = { id: OTHER, name: "GTM", via: "agent", client: null } as unknown as Actor;
const PLATFORM: Actor = { id: "platform", name: "OpenComputer", via: "system", client: null } as unknown as Actor;
const BY = `user:${OWNER_ID}`;
const received = (input: string, delivery = "started") => ({ input, ifBusy: delivery === "steered" ? "steer" : "queue", delivery, interruptedTurnIds: [] });
const said = (text: string) => ({ text, parentCallId: null });

function journal() {
  const events: ApiEvent[] = [];
  let ms = Date.parse("2026-10-26T09:00:00.000Z");
  const add = (type: string, turnId: string | null, data: unknown, actor: Actor | null = null) => {
    const event: ApiEvent = { id: `ev_${events.length + 1}`, seq: events.length + 1, createdAt: new Date((ms += 10)).toISOString(), sessionId: SESSION, turnId, type, actor, data };
    events.push(event);
    return event;
  };
  const exchange = () => (foldEvents(SESSION, events).summary as FoldSummary).lastExchange;
  return { events, add, exchange };
}

describe("lastExchange in the fold", () => {
  it("is null until a person said a line", () => {
    const j = journal();
    expect(j.exchange()).toBeNull();
    j.add("message.received", T1, received("the digest"), PLATFORM);
    j.add("turn.started", T1, {});
    j.add("message.completed", T1, said("Noted."));
    j.add("turn.completed", T1, { text: "Noted." });
    expect(j.exchange()).toBeNull();
  });

  it("goes received, working, replied with the first line of the first text of the person's turn", () => {
    const j = journal();
    j.add("message.received", T1, received("dedupe  the\ncontacts"), OWNER);
    expect(j.exchange()).toEqual({ turnId: T1, input: "dedupe the contacts", by: BY, reply: null, state: "received" });
    j.add("turn.started", T1, {});
    expect(j.exchange()).toMatchObject({ reply: null, state: "working" });
    // A subagent's text and an empty one are no reply.
    j.add("message.completed", T1, { text: "inner", parentCallId: "call_1" });
    j.add("message.completed", T1, said("  \n"));
    expect(j.exchange()).toMatchObject({ reply: null, state: "working" });
    j.add("message.completed", T1, said("\nOn it.\nI will start with the CSV."));
    expect(j.exchange()).toEqual({ turnId: T1, input: "dedupe the contacts", by: BY, reply: "On it.", state: "replied" });
    // Later text of the turn does not replace the first.
    j.add("message.completed", T1, said("Done: 14 removed."));
    j.add("turn.completed", T1, { text: "Done: 14 removed." });
    expect(j.exchange()).toMatchObject({ reply: "On it.", state: "replied" });
  });

  it("cuts the input and the reply to 300 characters", () => {
    const j = journal();
    j.add("message.received", T1, received("a".repeat(400)), OWNER);
    j.add("turn.started", T1, {});
    j.add("message.completed", T1, said("b".repeat(400)));
    expect(j.exchange()!.input).toBe("a".repeat(300));
    expect(j.exchange()!.reply).toBe("b".repeat(300));
  });

  it("takes the turn's final text when no message carried one", () => {
    const j = journal();
    j.add("message.received", T1, received("status?"), OWNER);
    j.add("turn.started", T1, {});
    j.add("turn.completed", T1, { text: "All green.\nDetails follow." });
    expect(j.exchange()).toMatchObject({ reply: "All green.", state: "replied" });
  });

  it("is never written by a turn of an agent or the platform", () => {
    const j = journal();
    j.add("message.received", T1, received("dedupe the contacts"), OWNER);
    j.add("turn.started", T1, {});
    j.add("message.completed", T1, said("On it."));
    j.add("turn.completed", T1, { text: "On it." });
    const before = j.exchange();
    j.add("message.received", T2, received("a helper finished"), AGENT);
    j.add("turn.started", T2, {});
    j.add("message.completed", T2, said("Thanks, merged."));
    j.add("turn.completed", T2, { text: "Thanks, merged." });
    j.add("message.received", T3, received("digest"), PLATFORM);
    j.add("turn.started", T3, {});
    j.add("turn.failed", T3, { error: { code: "agent_failed", message: "x" } });
    expect(j.exchange()).toEqual(before);
  });

  it("does not take an agent's turn's text for a reply the person still waits for", () => {
    const j = journal();
    j.add("message.received", T1, received("from an agent"), AGENT);
    j.add("turn.started", T1, {});
    j.add("message.received", T2, received("and mine?", "queued"), OWNER);
    j.add("message.completed", T1, said("Reply to the agent."));
    j.add("turn.completed", T1, { text: "Reply to the agent." });
    expect(j.exchange()).toEqual({ turnId: T2, input: "and mine?", by: BY, reply: null, state: "received" });
    j.add("turn.started", T2, {});
    j.add("message.completed", T2, said("Yours is next."));
    expect(j.exchange()).toMatchObject({ turnId: T2, reply: "Yours is next.", state: "replied" });
  });

  it("is failed when the person's turn fails, keeping a reply already given", () => {
    const j = journal();
    j.add("message.received", T1, received("deploy"), OWNER);
    j.add("turn.started", T1, {});
    j.add("turn.failed", T1, { error: { code: "agent_failed", message: "boom" } });
    expect(j.exchange()).toEqual({ turnId: T1, input: "deploy", by: BY, reply: null, state: "failed" });
    j.add("message.received", T2, received("again"), OWNER);
    j.add("turn.started", T2, {});
    j.add("message.completed", T2, said("Deploying."));
    j.add("turn.failed", T2, { error: { code: "agent_failed", message: "boom" } });
    expect(j.exchange()).toEqual({ turnId: T2, input: "again", by: BY, reply: "Deploying.", state: "failed" });
  });

  it("binds a steered line's reply to the text after the turn read it", () => {
    const j = journal();
    j.add("message.received", T1, received("from an agent"), AGENT);
    j.add("turn.started", T1, {});
    j.add("message.completed", T1, said("Working on the agent's request."));
    const steer = j.add("message.received", T1, received("also check staging", "steered"), OWNER);
    expect(j.exchange()).toEqual({ turnId: T1, input: "also check staging", by: BY, reply: null, state: "working" });
    // Text before the turn read the line answers something else.
    j.add("message.completed", T1, said("Still on the first thing."));
    expect(j.exchange()).toMatchObject({ reply: null, state: "working" });
    j.add("turn.steered", T1, { messageSeq: steer.seq });
    j.add("message.completed", T1, said("Staging is fine."));
    expect(j.exchange()).toEqual({ turnId: T1, input: "also check staging", by: BY, reply: "Staging is fine.", state: "replied" });
  });

  it("moves with a steered line its turn ended without reading to the turn that takes it", () => {
    const j = journal();
    j.add("message.received", T1, received("first"), OWNER);
    j.add("turn.started", T1, {});
    j.add("message.completed", T1, said("First answer."));
    j.add("message.received", T1, received("second", "steered"), OWNER);
    j.add("turn.failed", T1, { error: { code: "agent_failed", message: "boom" } });
    // Not this line's failure: it was never read.
    expect(j.exchange()).toMatchObject({ input: "second", reply: null, state: "working" });
    j.add("turn.queued", T2, {});
    expect(j.exchange()).toEqual({ turnId: T2, input: "second", by: BY, reply: null, state: "received" });
    j.add("turn.started", T2, {});
    j.add("message.completed", T2, said("Second answer."));
    expect(j.exchange()).toEqual({ turnId: T2, input: "second", by: BY, reply: "Second answer.", state: "replied" });
  });
});

type Log = Awaited<ReturnType<typeof openLog>>;
const revision = (log: Log) => log.inside((_, state) => state.storage.sql.exec<{ revision: number }>("SELECT revision FROM meta").one().revision);
const read = async (log: Log) => {
  const got = await log.stub.summary(undefined, member());
  if (!got.ok) throw new Error("summary refused");
  return got.summary;
};
const settings = { model: "claude-opus-5-5", effort: "high", mode: "default" };

describe("lastExchange in the summary Org receives", () => {
  it("is starting from the accept of a session with no machine, then the journal's", async () => {
    const log = await openLog();
    await log.stub.accept(member(), { id: T1, kind: "turn", body: { input: "dedupe the contacts" } });
    expect((await read(log)).lastExchange).toEqual({ turnId: T1, input: "dedupe the contacts", by: BY, reply: null, state: "starting" });
    await log.flush();
    expect(log.fakes.summaries.at(-1)!.summary.lastExchange).toMatchObject({ turnId: T1, state: "starting" });

    await log.stub.append(log.identity, 1, [
      log.ev(1, "session.status_changed", null, { from: null, to: "running" }),
      log.ev(2, "message.received", T1, received("dedupe the contacts"), OWNER),
      log.ev(3, "turn.started", T1, settings),
    ]);
    await log.stub.delivered(T1, { ok: true });
    expect((await read(log)).lastExchange).toMatchObject({ turnId: T1, reply: null, state: "working" });

    // The first text alone is a change Org is owed: the strip shows the reply before the turn ends.
    const before = await revision(log);
    await log.stub.append(log.identity, 1, [log.ev(4, "message.completed", T1, said("On it."))]);
    expect(await revision(log)).toBe(before + 1);
    await log.stub.append(log.identity, 1, [log.ev(5, "message.completed", T1, said("More."))]);
    expect(await revision(log)).toBe(before + 1);
    await log.flush();
    expect(log.fakes.summaries.at(-1)!.summary.lastExchange).toEqual({ turnId: T1, input: "dedupe the contacts", by: BY, reply: "On it.", state: "replied" });
  });

  it("is received for a line that waits while the session runs, and keeps the last one for an agent's", async () => {
    const log = await openLog({ access: accessOf({ agents: [`agent:${OTHER}`] }) });
    await log.stub.accept(member(), { id: T1, kind: "turn", body: { input: "first" } });
    await log.stub.append(log.identity, 1, [
      log.ev(1, "session.status_changed", null, { from: null, to: "running" }),
      log.ev(2, "message.received", T1, received("first"), OWNER),
      log.ev(3, "turn.started", T1, settings),
      log.ev(4, "message.completed", T1, said("First answer.")),
    ]);
    await log.stub.delivered(T1, { ok: true });
    // An agent's and the platform's turns wait: the person's exchange stays.
    expect(await log.stub.accept(agent(OTHER), { id: T3, kind: "turn", body: { input: "told by an agent" } })).toMatchObject({ ok: true });
    expect(await log.stub.accept(platform, { id: "tn_digest000001", kind: "turn", body: { input: "digest" } })).toMatchObject({ ok: true });
    expect((await read(log)).lastExchange).toMatchObject({ turnId: T1, reply: "First answer.", state: "replied" });
    await log.stub.accept(member(), { id: T2, kind: "turn", body: { input: "second", ifBusy: "queue" } });
    expect((await read(log)).lastExchange).toEqual({ turnId: T2, input: "second", by: BY, reply: null, state: "received" });
  });

  it("is failed, with the words, for a line the host refused", async () => {
    const log = await openLog();
    await log.stub.accept(member(), { id: T1, kind: "turn", body: { input: "one too many" } });
    await log.stub.delivered(T1, { ok: false, code: "queue_full", message: "The queue is full." });
    expect((await read(log)).lastExchange).toEqual({ turnId: T1, input: "one too many", by: BY, reply: null, state: "failed" });
  });
});

describe("who wrote a turn", () => {
  it("answers the author of a turn in the journal and of one that waits, and null for an unknown one", async () => {
    const log = await openLog({ access: accessOf({ agents: [`agent:${OTHER}`] }) });
    await log.stub.append(log.identity, 1, [
      log.ev(1, "message.received", T1, received("mine"), OWNER),
      log.ev(2, "turn.started", T1, settings),
      log.ev(3, "turn.completed", T1, { text: "ok" }),
      log.ev(4, "message.received", T2, { ...received("handed on"), said: { session: OTHER, turn: "tn_said00000001" } }, AGENT),
      log.ev(5, "turn.started", T2, settings),
      log.ev(6, "turn.completed", T2, { text: "ok" }),
      log.ev(7, "message.received", T3, received("digest"), PLATFORM),
      // A turn the harness began on its own: no message, no author.
      log.ev(8, "turn.started", "tn_harness00001", { trigger: "subagent", subagentId: "sa_1" }),
    ]);
    expect(await log.stub.turnAuthor(T1)).toEqual({ by: BY, kind: "person", said: null });
    expect(await log.stub.turnAuthor(T2)).toEqual({ by: `agent:${OTHER}`, kind: "agent", said: { session: OTHER, turn: "tn_said00000001" } });
    expect(await log.stub.turnAuthor(T3)).toEqual({ by: "platform", kind: "platform", said: null });
    expect(await log.stub.turnAuthor("tn_harness00001")).toEqual({ by: "platform", kind: "platform", said: null });
    expect(await log.stub.turnAuthor("tn_unknown00001")).toBeNull();

    // Accepted and not yet with the host: who the inbox took it from, and the `said` its body carries.
    await log.stub.accept(member(), { id: "tn_wait00000001", kind: "turn", body: { input: "waiting" } });
    await log.stub.accept(agent(OTHER), { id: "tn_wait00000002", kind: "turn", body: { input: "hand-on", said: { session: SESSION, turn: T1 } } });
    await log.stub.accept(platform, { id: "tn_wait00000003", kind: "turn", body: { input: "digest" } });
    expect(await log.stub.turnAuthor("tn_wait00000001")).toEqual({ by: BY, kind: "person", said: null });
    expect(await log.stub.turnAuthor("tn_wait00000002")).toEqual({ by: `agent:${OTHER}`, kind: "agent", said: { session: SESSION, turn: T1 } });
    expect(await log.stub.turnAuthor("tn_wait00000003")).toEqual({ by: "platform", kind: "platform", said: null });
    // A refused entry never became a turn.
    await log.stub.delivered("tn_wait00000001", { ok: false, code: "queue_full", message: "full" });
    expect(await log.stub.turnAuthor("tn_wait00000001")).toBeNull();
  });
});

describe("the host's keep-alive", () => {
  const lastActiveAt = async (log: Log) => (await read(log)).lastActiveAt;
  const age = (log: Log, ms: number) =>
    log.inside((instance) => {
      (instance as unknown as { meta: { slotAt: number } }).meta.slotAt -= ms;
    });

  it("moves lastActiveAt during a running turn and publishes it once the slot is 30 s old", async () => {
    const log = await openLog();
    await log.stub.append(log.identity, 1, [
      log.ev(1, "session.status_changed", null, { from: null, to: "running" }),
      log.ev(2, "message.received", T1, received("run the long job"), OWNER),
      log.ev(3, "turn.started", T1, settings),
      log.ev(4, "tool.started", T1, { toolName: "Bash", callId: "c1", parentCallId: null, title: "sleep", input: {}, inputTruncated: false }),
    ]);
    const journaled = await lastActiveAt(log);
    expect(journaled).toBe("2026-10-26T09:00:00.040Z");
    const before = await revision(log);

    // A fresh slot: the time moves, nothing is owed yet.
    await log.stub.keepAlive(log.identity, 1);
    const first = (await lastActiveAt(log))!;
    expect(Date.parse(first)).toBeGreaterThan(Date.parse(journaled!));
    expect(await revision(log)).toBe(before);

    await age(log, SLOT_REFRESH_MS + 1);
    await log.stub.keepAlive(log.identity, 1);
    expect(await revision(log)).toBe(before + 1);
    await log.flush();
    const sent = log.fakes.summaries.at(-1)!;
    expect(sent.revision).toBe(before + 1);
    expect(Date.parse(sent.summary.lastActiveAt!)).toBeGreaterThanOrEqual(Date.parse(first));
    // The exchange and the turn are as the journal left them.
    expect(sent.summary).toMatchObject({ activeTurnId: T1, lastSeq: 4, lastExchange: { turnId: T1, state: "working" } });

    // The next event folds as before.
    await log.stub.append(log.identity, 1, [log.ev(5, "tool.completed", T1, { callId: "c1" })]);
    expect((await read(log)).lastSeq).toBe(5);
  });

  it("is ignored with no turn running, for another epoch and for another session", async () => {
    const log = await openLog();
    // A log that has nothing yet.
    await log.stub.keepAlive(log.identity, 1);
    await log.stub.append(log.identity, 1, [
      log.ev(1, "message.received", T1, received("quick"), OWNER),
      log.ev(2, "turn.started", T1, settings),
    ]);
    const running = await lastActiveAt(log);
    await age(log, SLOT_REFRESH_MS + 1);
    const before = await revision(log);
    await log.stub.keepAlive(log.identity, 2);
    await log.stub.keepAlive({ ...log.identity, sessionId: OTHER }, 1);
    expect(await lastActiveAt(log)).toBe(running);
    expect(await revision(log)).toBe(before);

    await log.stub.append(log.identity, 1, [log.ev(3, "turn.completed", T1, { text: "done" })]);
    const ended = await lastActiveAt(log);
    await age(log, SLOT_REFRESH_MS + 1);
    const after = await revision(log);
    await log.stub.keepAlive(log.identity, 1);
    expect(await lastActiveAt(log)).toBe(ended);
    expect(await revision(log)).toBe(after);
  });
});
