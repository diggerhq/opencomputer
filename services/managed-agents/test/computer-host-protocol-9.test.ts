import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { slackSessionIdNow } from "../src/ids/slack-ids.js";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";
import type { DeliveredOutcome, InboxEntry } from "../src/actors/session-log/contract.js";
import { openFilePass } from "../src/slack-api/file-pass.js";
import { member, withActor } from "./org.test.js";
import { open, publish } from "./published-bot.js";
import { linkSlack } from "./fixtures/computer-link.js";
import { bot, specs, toHost } from "./fixtures/host-protocol-9.js";

/**
 * A host at protocol 9 against the real Computer (design 029, 4.3.1): what the socket does around the bridge, whose
 * translation test/host-bridge.test.ts holds. A session run twice, or a turn lost, is what a mistake here costs.
 */

const ORIGIN = "https://managedagents.test";
const KEY = "test-computer-host-token-key";
type Stub = DurableObjectStub<ComputerDurableObject>;
const inside = <T,>(stub: Stub, fn: (instance: any, state: DurableObjectState) => T) => runInDurableObject(stub, fn as never) as Promise<T>;

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 150; i += 1) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${what} not reached`);
}

const ID = "cs_00000000000000000000000001";
const keyOf = (org: string) => `T${org}:C1:1.2`;

/** An organization's Computer with one Slack thread's session, whose id is not its key's hash, and one message waiting. */
async function computer(org: string, sessionId = ID) {
  const stub = (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS.getByName(org);
  await linkSlack(stub, org, { teamId: `T${org}`, teamName: "Nine", botUserId: "UBOT", botToken: "xoxb-nine" });
  const fakes = { entries: [] as InboxEntry[], delivered: [] as { id: string; outcome: DeliveredOutcome }[], wakes: 0 };
  await inside(stub, (instance) => {
    instance.actors.log = () => ({
      inbox: async () => ({ entries: fakes.entries.slice(), epoch: 3, lastSeq: 7 }),
      delivered: async (id: string, outcome: DeliveredOutcome) => {
        fakes.delivered.push({ id, outcome });
        fakes.entries = fakes.entries.filter((entry) => entry.id !== id);
      },
      epochTail: async () => null,
    });
    instance.actors.live = () => ({ publish: async () => ({ head: "1" }) });
    instance.actors.org = () => ({ forHost: async () => ({ sessions: [], admins: [], knowledge: null }), acceptMachine: async () => ({ accepted: true }) });
    instance.actors.slack = () => ({ forHost: async () => ({ people: [], slack: null }), import: async () => undefined, billing: async () => "shown" });
    instance.admission = async () => ({ deliver: true });
    instance.wakeForApi = async () => void fakes.wakes++;
    instance.api.deps.routeSession = async (session: unknown) => ({ session, model: { mode: "managed" } });
  });
  const now = new Date().toISOString();
  const settings = { model: null, effort: null, mode: "auto", speed: null };
  await stub.start({
    session: {
      id: sessionId, title: "A thread", status: "idle", archived: false, owner: { id: `slack:T${org}:U1`, name: "Ada", email: null },
      origin: { type: "slack", client: null, slack: { teamId: `T${org}`, channelId: "C1", channelName: null, threadTs: "1.2", url: "https://slack.test/t" } },
      settings, metadata: {}, machine: org, role: null, createdAt: now, lastActiveAt: now,
    },
    settings, role: null, bot: null,
  } as never);
  expect(await inside(stub, (instance) => instance.api.row(sessionId).key)).toBe(keyOf(org));
  const waiting = (id: string) =>
    (fakes.entries = [{ id, kind: "turn", body: { input: "go", turnId: `turn_${id}` }, by: "user:usr_1", actor: { subject: "usr_1", kind: "member", via: "api", admin: false }, trace: "req_1", at: Date.now(), surfaceId: null }]);
  return { stub, fakes, waiting, status: () => inside(stub, (instance) => instance.api.row(sessionId).status as string) };
}

/** A fake host: `hello` at `protocol`, answering each start and api frame. */
async function host(org: string, protocol: number, hello: Record<string, unknown> = {}) {
  const upgraded = await SELF.fetch(`${ORIGIN}/v1/computer/host?organizationId=${org}`, { headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken(KEY, org)}` } });
  const socket = upgraded.webSocket!;
  socket.accept();
  const frames: any[] = [];
  const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
  const say = (frame: unknown) => socket.send(JSON.stringify(frame));
  socket.addEventListener("message", (event) => {
    const frame = JSON.parse(String(event.data));
    frames.push(frame);
    if (frame.t === "api") say({ t: "api-result", id: frame.id, result: { accepted: frame.idempotencyKey } });
    if (frame.t === "start") say({ t: "started", id: frame.id, sessionId: frame.session.sessionId, status: "idle" });
  });
  const greet = (more: Record<string, unknown> = hello) => say({ t: "hello", protocol, hostId: org, version: "test", sessions: [], ...(protocol >= 9 ? { features: [] } : {}), ...more });
  const heard = (t: string, count = 1) => until(() => frames.filter((frame) => frame.t === t), (all) => all.length >= count, `${count} ${t}`);
  greet();
  return { frames, socket, closed, say, greet, heard };
}

describe("a host at protocol 9", () => {
  it("refuses a replaced Slack journal once on hello, never a miss or a host without support", async () => {
    const org = "nine-retired";
    const successor = slackSessionIdNow(keyOf(org));
    const old = "cs_1111111111111111";
    const { stub } = await computer(org, successor);
    const reads: string[] = [];
    const said: string[] = [];
    await inside(stub, (instance) => {
      const telemetry = (instance.api as unknown as { deps: { telemetry: { recovery(kind: string, fields: { sessionId?: string; reason?: string }): void } } }).deps.telemetry;
      const recovery = telemetry.recovery.bind(telemetry);
      telemetry.recovery = (kind, fields) => {
        if (kind.startsWith("journal_")) said.push(`${fields.sessionId} ${kind} ${fields.reason ?? ""}`.trim());
        recovery(kind as never, fields);
      };
      const log = instance.actors.log;
      instance.actors.log = (id: string) => ({
        ...log(id),
        slackJournal: async () => {
          reads.push(id);
          if (id === "cs_2222222222222222") return null;
          return { teamId: `T${org}`, channelId: "C1", threadTs: id === "cs_3333333333333333" ? "1.3" : "1.2",
            epoch: 1, ack: 5, createdAt: id === successor ? 2 : id === "cs_4444444444444444" ? 3 : 1 };
        },
      });
    });
    const journal = { sessionId: old, epoch: 1, lastSeq: 8 };
    const journals = [
      { ...journal, sessionId: "cs_2222222222222222" }, // missing origin
      { ...journal, sessionId: "cs_3333333333333333" }, // a thread no row here holds
      { ...journal, sessionId: "cs_4444444444444444" }, // newer than the row
      { ...journal, sessionId: "cs_5555555555555555", epoch: 2 },
      { ...journal, sessionId: "cs_6666666666666666", lastSeq: 4 },
      journal, journal,
    ];
    const before = await host(org, 9, { journals });
    await before.heard("welcome");
    const after = await host(org, 9, { journals, features: ["journal-retired"] });
    await after.heard("journal-retired", 2);
    expect(before.frames.some((f) => f.t === "journal-retired")).toBe(false);
    expect(reads.filter((id) => id === old)).toHaveLength(1);
    expect(after.frames.filter((f) => f.t === "journal-retired" || f.t === "journal-ack")).toEqual([
      { t: "journal-retired", ...journal, sessionId: "cs_3333333333333333", unstoredTail: 3 },
      { t: "journal-retired", ...journal, unstoredTail: 3 },
    ]);
    // Every journal kept says why, every refusal by which proof (a host without support is not asked at all).
    expect(said.sort()).toEqual([
      `${old} journal_retired successor`,
      "cs_2222222222222222 journal_kept no_origin",
      "cs_3333333333333333 journal_retired no_row",
      "cs_4444444444444444 journal_kept successor_differs",
      "cs_5555555555555555 journal_kept log_differs",
      "cs_6666666666666666 journal_kept log_differs",
    ].sort());
    after.socket.close();
  });

  it("refuses a Slack journal whose thread's row has another id that is not today's, only when that session is the later one", async () => {
    const org = "nine-renamed";
    const holder = "cs_9999999999999999";
    const { stub } = await computer(org, holder);
    const said: string[] = [];
    await inside(stub, (instance) => {
      const telemetry = (instance.api as unknown as { deps: { telemetry: { recovery(kind: string, fields: { sessionId?: string; reason?: string }): void } } }).deps.telemetry;
      const recovery = telemetry.recovery.bind(telemetry);
      telemetry.recovery = (kind, fields) => {
        if (kind.startsWith("journal_")) said.push(`${fields.sessionId} ${kind} ${fields.reason ?? ""}`.trim());
        recovery(kind as never, fields);
      };
      const log = instance.actors.log;
      instance.actors.log = (id: string) => ({
        ...log(id),
        slackJournal: async () => ({ teamId: `T${org}`, channelId: "C1", threadTs: "1.2", epoch: 1, ack: 8, createdAt: id === holder ? 2 : id === "cs_4444444444444444" ? 3 : 1 }),
      });
    });
    const journal = { sessionId: "cs_1111111111111111", epoch: 1, lastSeq: 8 };
    // The row's own journal is never asked about: it has a row.
    const h = await host(org, 9, { journals: [{ ...journal, sessionId: "cs_4444444444444444" }, { ...journal, sessionId: holder }, journal], features: ["journal-retired"] });
    await h.heard("journal-retired");
    expect(h.frames.filter((f) => f.t === "journal-retired")).toEqual([{ t: "journal-retired", ...journal, unstoredTail: 0 }]);
    expect(said.sort()).toEqual(["cs_1111111111111111 journal_retired other", "cs_4444444444444444 journal_kept successor_differs"]);
    h.socket.close();
  });

  it("runs a Slack thread's turn by the session's id alone, and its reports are taken by it", async () => {
    const org = "nine-turn";
    const { stub, fakes, waiting, status } = await computer(org);
    waiting("in_1");
    const { heard, say, greet } = await host(org, 9, { sessions: [{ sessionId: ID, status: "busy" }] });
    const [welcome] = await heard("welcome");
    expect(welcome).toMatchObject({ protocol: 9, credentials: { slack: null } });
    // What it reported at its hello is known by the row, whose key it never said.
    await until(status, (now) => now === "busy", "the hello's report");

    await stub.drain(ID);
    await until(() => fakes.delivered, (all) => all.length === 1, "delivered");
    const [api] = await heard("api");
    expect(api).toMatchObject({ sessionId: ID, idempotencyKey: "in_1", session: { sessionId: ID, delivery: { mode: "slack", team: `T${org}`, channel: "C1", threadTs: "1.2" } } });
    for (const old of ["key", "kind", "channel"]) expect(api.session).not.toHaveProperty(old);

    // A second hello on the same socket is read the same way.
    greet({ sessions: [{ sessionId: ID, status: "idle" }] });
    await heard("welcome", 2);
    await until(status, (now) => now === "idle", "the second hello's report");

    // A request for a session this computer has not is told so.
    say({ t: "token", id: "q1", sessionId: "cs_unknown" });
    expect((await heard("token"))[0]).toMatchObject({ id: "q1", error: expect.any(String) });
  });

  it("delivers a Slack message with a pass per file, new at each try beside the same turn, by the token Slack last gave", async () => {
    const org = "nine-files";
    const { stub, fakes } = await computer(org);
    const { heard, frames } = await host(org, 9);
    await heard("welcome");
    let botToken: string | null = "xoxb-one";
    let asked = 0;
    await inside(stub, (instance) => {
      instance.actors.slack = () => ({ forHost: async () => (asked++, { people: [], slack: botToken && { botToken, teamId: `T${org}` } }), import: async () => undefined, billing: async () => "shown" });
      // As after an eviction: nothing is held.
      instance.slackToken.held = undefined;
    });
    const file = (id: string, host = "files.slack.com") => ({ id, name: "a.png", mimetype: "image/png", url_private: `https://${host}/${id}` });
    const send = async (id: string, files: unknown[], context: unknown[] = []) => {
      const slack = { userId: "U1", ts: "1.2", files, mentioned: true, context, linked: [] };
      fakes.entries = [{ id, kind: "turn", body: { input: "look", turnId: `turn_${id}`, slack }, by: "slack:U1", actor: { subject: "U1", kind: "slack", via: "slack", admin: false }, trace: "req_1", at: Date.now(), surfaceId: null } as never];
      const before = frames.length;
      await stub.drain(ID);
      return (await until(() => frames.slice(before).filter((frame) => frame.t === "api"), (all) => all.length > 0, id))[0];
    };
    const { BLUE_CHANNEL_ENCRYPTION_KEY: key } = env as unknown as { BLUE_CHANNEL_ENCRYPTION_KEY: string };
    const open = (pass: string) => openFilePass(pass, { organizationId: org, sessionId: ID }, key);

    // A message without files asks nobody anything.
    expect((await send("in_none", [])).input).not.toHaveProperty("passes");
    expect(asked).toBe(0);

    // Its own files and those of a message held for the thread; none for a file kept elsewhere.
    const held = [{ ok: true, messages: [{ ts: "1.1", userId: "U2", text: "before", slackFiles: [file("F2")] }] }];
    const first = await send("in_1", [file("F1"), file("F3", "drive.google.com")], held);
    expect(first.input.as).toBe("slack-turn");
    expect(Object.keys(first.input.passes).sort()).toEqual(["F1", "F2"]);
    expect(first).not.toHaveProperty("filePasses");
    expect(JSON.stringify(first)).not.toContain("xoxb-one");
    expect(await open(first.input.passes.F1)).toMatchObject({ url: "https://files.slack.com/F1", token: "xoxb-one" });
    expect(asked).toBe(1);

    // Tried again: the same turn, whose hash tells the retry, and another pass, with no more asking.
    const again = await send("in_1", [file("F1"), file("F3", "drive.google.com")], held);
    expect(again.input.turn).toEqual(first.input.turn);
    expect(again.input.passes.F1).not.toBe(first.input.passes.F1);
    expect(asked).toBe(1);

    // Slack was installed again, then taken away.
    botToken = "xoxb-two";
    await stub.changed("slack");
    await until(() => asked, (n) => n > 1, "the change read");
    expect(await open((await send("in_2", [file("F1")])).input.passes.F1)).toMatchObject({ token: "xoxb-two" });
    botToken = null;
    const seen = asked;
    await stub.changed("slack");
    await until(() => asked, (n) => n > seen, "the removal read");
    expect((await send("in_3", [file("F1")])).input.passes).toEqual({});

    // The Slack actor cannot be asked: the message goes all the same.
    await inside(stub, (instance) => {
      instance.slackToken.held = undefined;
      instance.actors.slack = () => ({ forHost: async () => Promise.reject(new Error("down")) });
    });
    expect((await send("in_4", [file("F1")])).input).not.toHaveProperty("passes");
  });

  // The bridge drops `params.slack` and vouches for it as `input` only beside the session's spec (host-bridge.ts `api`):
  // a press delivered without the spec would reach the runner as nobody's. The drain sends the spec with every call.
  it("delivers a Slack press with the session's spec, so what the gateway vouches for of it arrives", async () => {
    const org = "nine-press";
    const { stub, fakes } = await computer(org);
    const from = (subject: string, id: string): InboxEntry =>
      ({ id, kind: "answer", body: { askId: "ask_1", slack: { userId: subject, value: "allow" } }, by: `slack:${subject}`, actor: { subject, kind: "slack", via: "slack", admin: false }, trace: "req_1", at: Date.now(), surfaceId: null }) as never;
    const { heard } = await host(org, 9);
    await heard("welcome");
    for (const [subject, id, authority] of [["U1", "in_owner", "owner"], ["U2", "in_other", "driver"]] as const) {
      fakes.entries = [from(subject, id)];
      await stub.drain(ID);
      await until(() => fakes.delivered, (all) => all.some((d) => d.id === id), `${id} delivered`);
      const api = (await heard("api")).find((frame) => frame.idempotencyKey === id);
      expect(api).toMatchObject({ method: "asks.answer", session: { sessionId: ID, delivery: { mode: "slack" } }, input: { authority, as: "slack-press", press: { userId: subject, value: "allow" } } });
      expect(api.params).toEqual({ askId: "ask_1", sessionId: ID });
    }
  });

  it("types a Slack message by what the runner there is takes, known before anything follows the welcome", async () => {
    const org = "nine-typed";
    const { stub, fakes } = await computer(org);
    const slack = { userId: "U1", ts: "1.2", files: [], mentioned: true, context: [], linked: [], named: { people: { U1: "Ada" }, where: "#eng" } };
    const actor = { subject: `slack:T${org}:U1`, kind: "member" as const, via: "slack" as const, admin: false };
    const write = (id: string) => (fakes.entries = [{ id, kind: "turn", body: { input: "go", slack }, by: `user:${actor.subject}`, actor, trace: null, at: Date.now(), surfaceId: null }] as never);
    const features = () => inside(stub, (instance) => instance.api.row(ID).runnerFeatures as string | null);
    const sent = async (id: string, from: { frames: any[] }) => {
      write(id);
      await stub.drain(ID);
      return (await until(() => from.frames.filter((frame) => frame.t === "api" && frame.idempotencyKey === id), (all) => all.length > 0, id))[0].input.as as string;
    };
    const takes = { features: ["typed-input"] };

    // The runner it kept is from before its update.
    const first = await host(org, 9, { ...takes, sessions: [{ sessionId: ID, status: "idle" }] });
    await first.heard("welcome");
    expect(await features()).toBe("[]");
    expect(await sent("in_1", first)).toBe("slack-turn");

    // It stopped: the next is the host's own. Then that one reports.
    first.say({ t: "session", report: { sessionId: ID, status: "stopped" } });
    await until(features, (now) => now === null, "the stop");
    expect(await sent("in_2", first)).toBe("typed");
    first.say({ t: "session", report: { sessionId: ID, status: "idle", ...takes } });
    await until(features, (now) => now === '["typed-input"]', "its report");
    expect(await sent("in_3", first)).toBe("typed");

    // A host back without it, itself older: what the last runner took is not kept.
    const second = await host(org, 9);
    await second.heard("welcome");
    expect(await features()).toBeNull();
    expect(await sent("in_4", second)).toBe("slack-turn");
  });

  it("is refused above what this gateway speaks, before anything it says is taken, and leaves the host there is", async () => {
    const org = "nine-ahead";
    const { status } = await computer(org);
    const today = await host(org, 8);
    await today.heard("welcome");
    const ahead = await host(org, 10, { sessions: [{ sessionId: ID, status: "busy" }] });
    expect(await ahead.closed).toBe(4012);
    expect(ahead.frames).toEqual([]);
    expect(await status()).not.toBe("busy");
    today.say({ t: "session", report: { key: keyOf(org), sessionId: ID, status: "busy" } });
    await until(status, (now) => now === "busy", "the first host still heard");
  });

  // A real eviction, as across a deploy: the object's memory goes and its sockets hibernate. It waits out what a hello
  // left running, about fifteen seconds here, so the three are evicted together.
  it("keeps each host's format through an eviction, and asks again where none was kept", { timeout: 60_000 }, async () => {
    /** A welcomed host at `protocol`; `written` is what an earlier build left on its socket, where that differs. */
    const welcomed = async (org: string, protocol: number, written?: Record<string, unknown>) => {
      const { stub, status } = await computer(org);
      const connected = await host(org, protocol);
      await connected.heard("welcome");
      if (written) await inside(stub, (_instance, state) => state.getWebSockets().forEach((ws) => ws.serializeAttachment(written)));
      return { stub, status, before: await inside(stub, (instance) => instance), ...connected };
    };
    const org = "eight-woke";
    const nine = await welcomed("nine-woke", 9);
    // The build before this one kept no format on a socket it welcomed at 8.
    const eight = await welcomed(org, 8, { hostId: org, version: "test", connectedAt: 1, hostProtocol: 8, welcomed: true });
    const lost = await welcomed("nine-woke-lost", 9, { welcomed: true, hostProtocol: 9 });
    await Promise.all([nine, eight, lost].map(({ stub }) => evictDurableObject(stub)));
    for (const { stub, before } of [nine, eight, lost]) expect(await inside(stub, (instance) => instance === before)).toBe(false);

    nine.say({ t: "session", report: { sessionId: ID, status: "busy" } });
    await until(nine.status, (now) => now === "busy", "a report after the eviction");

    // Both directions stay the old host's own frames, and it is not welcomed again.
    eight.say({ t: "session", report: { key: keyOf(org), sessionId: ID, status: "busy" } });
    await until(eight.status, (now) => now === "busy", "an old host's report after the eviction");
    const model = { t: "model", sessionKey: keyOf(org), model: { mode: "managed", baseUrl: "https://models.test", token: "t" } };
    expect(await inside(eight.stub, (instance) => instance.send(model))).toBe(true);
    expect((await eight.heard("model"))[0]).toEqual(model);
    expect(eight.frames.filter((frame) => frame.t === "welcome")).toHaveLength(1);

    expect(await lost.closed).toBe(4011);
  });

  it("does not take the hello of a socket replaced while its welcome was made", async () => {
    const org = "nine-replaced";
    const { stub, status } = await computer(org);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    await inside(stub, (instance) => {
      const make = instance.hostCredentials.bind(instance);
      instance.hostCredentials = async (...args: unknown[]) => {
        if (!holding) {
          holding = true;
          await held;
        }
        return make(...args);
      };
    });
    const first = await host(org, 9, { sessions: [{ sessionId: ID, status: "busy" }] });
    await until(() => holding, Boolean, "the first welcome under way");
    // Nothing goes to a socket that is not welcomed yet.
    expect(await inside(stub, (instance) => instance.send({ t: "people", people: [] }))).toBe(false);
    const second = await host(org, 9, { sessions: [{ sessionId: ID, status: "idle" }] });
    await second.heard("welcome");
    await until(status, (now) => now === "idle", "the second host's report");
    release();
    expect(await first.closed).toBe(4001);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(first.frames).toEqual([]);
    expect(await status()).toBe("idle");
  });

  it("hands over from 9 to an old host that comes back, in the old host's own frames", async () => {
    const org = "nine-back";
    const { stub, fakes, waiting } = await computer(org);
    await (await host(org, 9)).heard("welcome");
    const old = await host(org, 8);
    expect((await old.heard("welcome"))[0]).toMatchObject({ protocol: 8, credentials: { slackBotToken: "" } });
    waiting("in_1");
    await stub.drain(ID);
    await until(() => fakes.delivered, (all) => all.length === 1, "delivered");
    expect((await old.heard("api"))[0].session).toMatchObject({ key: keyOf(org), kind: "thread", channel: "C1" });
  });

  it("keeps a message it cannot address truthfully, tells its thread once, and delivers it to a host that can take it", async () => {
    const org = "nine-blocked";
    const { stub, fakes, waiting } = await computer(org);
    await inside(stub, (_i, state) => state.storage.sql.exec("UPDATE sessions SET team_id = 'TOTHER' WHERE session_id = ?", ID));
    const told: string[] = [];
    await inside(stub, (instance) => {
      const slack = instance.actors.slack();
      // The first call fails: it is owed, so it is made again.
      let calls = 0;
      instance.actors.slack = () => ({ ...slack, held: async (id: string) => { if (++calls === 1) throw new Error("slack is away"); told.push(id); } });
    });
    const nine = await host(org, 9);
    await nine.heard("welcome");
    // A start alone holds nobody's message.
    await stub.drain(ID).catch(() => undefined);
    expect(await inside(stub, (_i, state) => [...state.storage.sql.exec("SELECT 1 FROM settings WHERE key LIKE 'held:%'")])).toEqual([]);
    waiting("in_1");
    await stub.drain(ID).catch(() => undefined);
    await stub.drain(ID).catch(() => undefined);
    await until(() => told, (all) => all.length > 0, "the thread told");
    await stub.drain(ID).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(nine.frames.filter((frame) => frame.t === "api" || frame.t === "start")).toEqual([]);
    expect([fakes.entries.length, fakes.delivered.length, fakes.wakes]).toEqual([1, 0, 0]);
    expect(told).toEqual([ID]);
    await (await host(org, 8)).heard("welcome");
    await until(() => fakes.delivered, (all) => all.length === 1, "delivered to the old host");
  });

  // An older host would ignore `bot` and run the session as a person, with everything a person has: this is all there is between them.
  it("sends a published bot's frame only to a host that names it", async () => {
    const heardBy = async (org: string, protocol: number, hello?: Record<string, unknown>) => {
      const { stub } = await computer(org);
      const { heard, frames } = await host(org, protocol, hello);
      await heard("welcome");
      await inside(stub, (_i, state) => state.storage.sql.exec("UPDATE sessions SET runner_key = ?, session_id = ? WHERE session_id = ?", specs.bot.eight.key, specs.bot.eight.sessionId, ID));
      const sent = [];
      for (const { eight } of [...toHost.start, ...toHost.api].filter((pair) => pair.eight.bot)) sent.push(await inside(stub, (instance) => instance.send(eight)));
      // Refused before the drain makes a frame too, so the message waits as unsayable and not as a lost host's.
      const blocked = await inside(stub, (instance) => instance.api.deps.blocked(specs.bot.eight, bot));
      await inside(stub, (instance) => instance.send({ t: "people", people: [] }));
      await heard("people");
      return { sent, blocked, frames: frames.filter((frame) => frame.session?.sessionId === specs.bot.eight.sessionId).map((frame) => frame.bot) };
    };
    const no = { sent: [false, false], blocked: "this host runs no published bot", frames: [] };
    expect(await heardBy("eight-bot", 8)).toEqual(no);
    expect(await heardBy("nine-no-bot", 9, { features: ["previews"] })).toEqual(no);
    expect(await heardBy("nine-bot", 9, { features: ["published-bots"] })).toEqual({ sent: [true, true], blocked: undefined, frames: [bot, bot] });
  });

  it("runs a bot's session as the bot, in its own folder, with the repositories it has now", async () => {
    const org = "nine-runs-bot";
    const { stub, waiting } = await computer(org);
    // As GitHub lists them, at the host's hello too.
    await inside(stub, (instance) => {
      const listed = [[1, "acme/web"], [2, "acme/api"]].map(([id, fullName]) => ({ installationId: "gh", id, fullName }));
      instance.put("repositories", JSON.stringify(listed));
      instance.repositories.refresh = async () => listed;
    });
    const { heard } = await host(org, 9, { features: ["published-bots"] });
    await heard("welcome");
    // A thread that ran as Ada's: her folder is on the row, and must not be the bot's.
    await inside(stub, (instance, state) => {
      state.storage.sql.exec("UPDATE sessions SET bot = 'cs_bot1' WHERE session_id = ?", ID);
      instance.publishedBots.named("cs_bot1", "Triage");
    });
    const give = (id: number, name: string) => inside(stub, (instance) => instance.botRepos.put("cs_bot1", { id, fullName: name }, "read"));
    // Its runner is gone; each frame that starts one says so before it is up, as the host asks for the clones' token first.
    const over = () => inside(stub, (instance) => instance.api.ended(instance.api.row(ID).key));
    const stopped = () => inside(stub, (_, state) => void state.storage.sql.exec("UPDATE sessions SET status = 'stopped', start_sent_at = NULL"));
    await give(1, "acme/web");
    await stub.drain(ID);
    await stopped();
    expect(await over()).toBe(true);
    waiting("in_1");
    await stub.drain(ID);
    expect(await over()).toBe(false);
    await give(2, "acme/api");
    waiting("in_2");
    await stub.drain(ID);
    const [web, api] = ["web", "api"].map((name) => ({ name, remote: `https://github.com/acme/${name}` }));
    const calls = await heard("api", 2);
    expect(calls.map((frame) => frame.bot)).toEqual([{ id: "cs_bot1", revision: expect.any(Number), repos: [web] }, { id: "cs_bot1", revision: expect.any(Number), repos: [web, api] }]);
    const [before, now] = calls.map((frame) => frame.bot.revision);
    expect(now).toBeGreaterThan(before);
    for (const { session } of calls) {
      expect(session.owner).toMatchObject({ id: "bot:cs_bot1", dir: "bot-cs_bot1", gitName: "Triage", gitEmail: "bot-cs_bot1@users.noreply.opencomputer.dev" });
      expect(JSON.stringify(session.owner)).not.toMatch(/Ada|U1/i);
    }
    // The start the row was made with: by its own path to the same frame, whose list has not changed.
    await stopped();
    await inside(stub, (instance) => instance.api.sendStart(ID, { entries: [], epoch: 3, lastSeq: 7 }));
    expect(await over()).toBe(false);
    expect((await heard("start")).at(-1)).toMatchObject({ bot: { id: "cs_bot1", revision: now, repos: [web, api] }, session: { owner: { dir: "bot-cs_bot1" } } });
  });

  it("starts a session as whom Org says, refuses a start that does not say, and gives a bot's message no pass to its files", async () => {
    const org = "nine-start-as";
    const { stub, fakes } = await computer(org);
    const { heard, frames } = await host(org, 9, { features: ["published-bots"] });
    await heard("welcome");
    const now = new Date().toISOString();
    const settings = { model: null, effort: null, mode: "auto", speed: null };
    const start = (id: string, bot?: unknown) => inside(stub, (instance) => instance.start({
      session: { id, title: "One", status: "idle", archived: false, owner: { id: "usr_01hzy3v8k2m4n6p8q0r2s4t6v8", name: "Ada", email: null }, origin: { type: "api", client: null, slack: null }, settings, metadata: {}, machine: org, role: null, createdAt: now, lastActiveAt: now },
      settings, role: null, idle: true, ...(bot === undefined ? {} : { bot }),
    }));
    const botOf = (id: string) => inside(stub, (instance) => instance.api.row(id)?.bot);
    const [mute, bots, again] = ["cs_startas000mute", "cs_startas000bots", ID];
    await expect(start(mute)).rejects.toThrow("does not say whom it runs as");
    expect(await botOf(mute)).toBeUndefined();
    await start(bots, { id: "cs_bot1", name: "Triage" });
    // A row that is there already takes it too.
    expect(await botOf(again)).toBeNull();
    await start(again, { id: "cs_bot1", name: "Triage" });
    expect([await botOf(bots), await botOf(again)]).toEqual(["cs_bot1", "cs_bot1"]);
    expect(await inside(stub, (instance) => instance.publishedBots.nameOf("cs_bot1"))).toBe("Triage");

    const files = [{ id: "F1", name: "a.png", mimetype: "image/png", url_private: "https://files.slack.com/F1" }];
    fakes.entries = [{ id: "in_file", kind: "turn", body: { input: "look", turnId: "turn_f", slack: { userId: "U1", ts: "1.2", files, mentioned: true, context: [], linked: [] } }, by: "slack:U1", actor: { subject: "U1", kind: "slack", via: "slack", admin: false }, trace: "req_1", at: Date.now(), surfaceId: null } as never];
    await stub.drain(ID);
    await until(() => frames, (all) => all.some((frame) => frame.t === "api"), "the turn");
    const turn = frames.find((frame) => frame.t === "api");
    expect(turn).toMatchObject({ bot: { id: "cs_bot1" }, input: { as: "slack-turn" } });
    expect(turn.input).not.toHaveProperty("passes");
  });

  // Every step of whom a session runs as, from Org's row to what the host is sent: lost at any, the bot runs as its owner.
  it("runs a session Org starts beneath a published bot as that bot, by its name, in the frame", async () => {
    const org = "nine-from-org";
    const [PUB, WORK, OWN] = ["cs_0000000000000901", "cs_0000000000000902", "cs_0000000000000903"] as const;
    const spec = await withActor(org, async (actor, fakes, sql) => {
      const a = member("usr_a", org);
      await actor.createSession(a, { id: OWN });
      publish(sql, PUB, org);
      open(sql, PUB);
      await actor.mutate(a, { name: "thread.rename", args: { sid: PUB, title: "Triage" }, idem: "r1" });
      await actor.createSession({ ...a, subject: PUB, kind: "agent", via: "agent", audiences: [], session: PUB }, { id: WORK, input: "Look" });
      await actor.drain();
      return fakes.calls.map((call) => call as [string, { session: { id: string } }]).find(([call, sent]) => call === "Computer.start" && sent.session.id === WORK)![1];
    });
    const { stub, waiting } = await computer(org);
    const { heard } = await host(org, 9, { features: ["published-bots"] });
    await heard("welcome");
    waiting("in_1");
    await stub.start(spec as never);
    await stub.drain(WORK);
    const [frame] = await heard("api");
    expect(frame).toMatchObject({ bot: { id: PUB, repos: [] }, session: { sessionId: WORK, owner: { id: `bot:${PUB}`, dir: `bot-${PUB}`, gitName: "Triage" } } });
  });

  it("keeps the folder a bot's repository was given, whatever is given or taken after it", async () => {
    const { stub } = await computer("nine-folders");
    const folders = await inside(stub, (instance, state) => {
      const now = () => instance.botRepos.of("cs_bot1").map((row: { id: number; folder: string }) => [row.id, row.folder]);
      instance.botRepos.put("cs_bot1", { id: 1, fullName: "bob/web" }, "read");
      instance.botRepos.put("cs_bot1", { id: 2, fullName: "Acme/Web" }, "read");
      instance.botRepos.put("cs_bot2", { id: 2, fullName: "Acme/Web" }, "read");
      const both = now();
      instance.botRepos.remove("cs_bot1", 1);
      const left = now();
      // Given again, renamed since: the folder it has.
      instance.botRepos.put("cs_bot1", { id: 2, fullName: "Acme/site" }, "read");
      const again = now();
      instance.botRepos.put("cs_bot1", { id: 1, fullName: "bob/web" }, "read");
      const back = now();
      // A table from before folders were kept: each gets one, once.
      state.storage.sql.exec("ALTER TABLE bot_repositories DROP COLUMN folder");
      instance.botRepos = new instance.botRepos.constructor(state.storage.sql);
      return { both, left, again, back, old: now(), other: instance.botRepos.of("cs_bot2")[0].folder };
    });
    expect(folders).toEqual({
      both: [[1, "web"], [2, "Acme-Web"]], left: [[2, "Acme-Web"]], again: [[2, "Acme-Web"]], back: [[2, "Acme-Web"], [1, "web"]],
      old: [[2, "Web"], [1, "bob-web"]], other: "Web",
    });
  });

  // One missing from the list is one whose clone the host removes.
  it("keeps the repositories of a GitHub installation that gives no token now, and drops those of one that is gone", async () => {
    const { stub } = await computer("nine-listing");
    const outcomes = [{ outcome: "failed", code: "x", message: "GitHub is away", retryable: true }, { outcome: "app_not_configured" }, { outcome: "not_connected" }];
    const kept = await inside(stub, async (instance) => {
      const all = [];
      for (const outcome of outcomes) {
        instance.put("repositories", JSON.stringify([{ installationId: "gh_1", id: 1, fullName: "acme/web" }, { installationId: "gh_2", id: 2, fullName: "gone/api" }]));
        instance.account = () => ({
          listGitHubInstallations: async () => [{ id: "gh_1", accountLogin: "acme", state: "active" }],
          mintGitHubInstallationToken: async () => outcome,
        });
        // Only what GitHub answered: a repository is given to a bot by this.
        const answered = await instance.repositories.refresh();
        all.push([answered.length, JSON.parse(instance.setting("repositories")).map((repository: { id: number }) => repository.id)]);
      }
      return all;
    });
    expect(kept).toEqual([[0, [1]], [0, [1]], [0, []]]);
  });

  // Design 034 section 2. The organization's list must never lose, or gain, what only one bot's App reaches.
  it("keeps a list for a bot with a GitHub App of its own, though it is suspended, and the organization's for every other", async () => {
    const { stub } = await computer("nine-own-listing");
    const lists = await inside(stub, async (instance) => {
      const shared = [{ installationId: "gh_1", id: 1, fullName: "acme/web" }];
      instance.put("repositories", JSON.stringify(shared));
      let own = true;
      instance.account = () => ({
        listGitHubInstallations: async (bot?: string) => [own && bot === "cs_a" ? { id: "gh_2", accountLogin: "acme", state: "suspended", own } : { id: "gh_1", accountLogin: "acme", state: "active" }],
        mintGitHubInstallationToken: async () => ({ outcome: "app_not_configured" }),
      });
      const listed = () => ["cs_a", "cs_b", undefined].map((bot) => instance.repositories.listed(bot).length);
      const seen = [listed()];
      for (const [bot, has] of [["cs_a", true], ["cs_b", true], ["cs_a", false]] as const) {
        own = has;
        await instance.repositories.refresh(bot);
        seen.push(listed());
      }
      return seen;
    });
    expect(lists).toEqual([[1, 1, 1], [0, 1, 1], [0, 1, 1], [1, 1, 1]]);
  });

  // The host drops a frame whose list is older than one it has seen, and refuses two lists under one revision.
  it("gives each list of a bot's repositories a later revision than the one before, whatever changed it", async () => {
    const { stub } = await computer("nine-revisions");
    const revisions = await inside(stub, (instance) => {
      const web = { name: "web", remote: "https://github.com/acme/web" };
      const lists = [[web], [web], [{ ...web, branch: "main" }], [{ ...web, branch: "trunk" }], [{ ...web, name: "acme-web" }], [{ ...web, remote: "https://github.com/acme/site" }], [], [], [web]];
      const said = lists.map((repos) => {
        instance.publishedBots.named("cs_bot1", `Triage ${repos.length}`);
        return instance.publishedBots.having("cs_bot1", repos).revision;
      });
      return [...said, instance.publishedBots.having("cs_bot2", []).revision];
    });
    // Which lists are the one before again, by revision; the rest each later. By the clock, so a Computer that lost its rows goes on.
    const nine = revisions.slice(0, 9);
    expect(nine.map((revision, i) => i > 0 && revision === nine[i - 1])).toEqual([false, true, false, false, false, false, false, true, false]);
    expect(nine).toEqual([...nine].sort((a, b) => a - b));
    for (const revision of [nine[0]!, revisions[9]!]) expect(Math.abs(Date.now() - revision)).toBeLessThan(30_000);
  });

  it("keeps a message of a bot's session it cannot say, and wakes no machine for it", async () => {
    for (const protocol of [8, 9]) {
      const org = `bot-held-${protocol}`;
      const { stub, fakes, waiting } = await computer(org);
      await inside(stub, (_i, state) => state.storage.sql.exec("UPDATE sessions SET owner_dir = 'bot-cs_bot1' WHERE session_id = ?", ID));
      const { heard, frames } = await host(org, protocol);
      await heard("welcome");
      waiting("in_1");
      await expect(inside(stub, (instance) => instance.api.sendOwed("drain", { sessionId: ID }))).rejects.toThrow("no bot named");
      expect(frames.filter((frame) => frame.t === "api" || frame.t === "start")).toEqual([]);
      expect([fakes.entries.length, fakes.delivered.length, fakes.wakes]).toEqual([1, 0, 0]);
    }
  });

  it("releases a removed sandbox's preview only while it is still that one", async () => {
    const org = "nine-previews";
    const { stub } = await computer(org);
    const released: string[] = [];
    await inside(stub, (instance, state) => {
      instance.previews.names = () => ({ getByName: (name: string) => ({ release: async () => void released.push(name) }) });
      for (const [name, port, session] of [["mine", 30001, keyOf(org)], ["by-port", 30002, "gone"], ["taken", 30003, "another"]] as const)
        state.storage.sql.exec("INSERT INTO previews (name, port, session, created_at) VALUES (?, ?, ?, 0)", name, port, session);
    });
    const { say, heard } = await host(org, 9);
    await heard("welcome");
    const asks = [["mine", { sessionId: ID }], ["by-port", { port: 30002 }], ["taken", { runnerKey: keyOf(org) }], ["taken", null], ["never", null]] as const;
    asks.forEach(([name, registered], i) => say({ t: "preview-cleanup", id: `p${i}`, name, registered }));
    expect(Object.fromEntries((await heard("preview-cleaned", asks.length)).map((frame) => [frame.id, frame.outcome]))).toEqual({ p0: "released", p1: "released", p2: "kept", p3: "kept", p4: "gone" });
    expect(released.sort()).toEqual(["by-port", "mine"]);
  });
});
