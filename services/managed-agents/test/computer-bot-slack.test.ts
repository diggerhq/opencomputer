import { createExecutionContext, env, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { secretContext } from "../src/actors/slack/bot-apps.js";
import type { SlackDurableObject } from "../src/actors/slack/durable-object.js";
import { ThreadWriterDurableObject } from "../src/actors/thread-writer/durable-object.js";
import { attachmentKey } from "../src/attachments/store.js";
import type { Principal } from "../src/auth/principal.js";
import { routeSlackPublic } from "../src/http/slack/webhooks.js";
import { sealAddress } from "../src/slack-api/bot-address.js";
import { seal } from "../src/crypto/seal.js";
import { sqlOf } from "../src/durable/sql.js";
import { connectAPlan } from "./plan-connected.js";
import { open, publish } from "./published-bot.js";

/**
 * What someone says to a published bot in Slack, from the event Slack signs to the answer it shows (work 218, E2·4): the
 * real route, Slack object, Org, session log, Computer and thread writer. Stand-ins: the host at the end of its socket, billing, the model's route, Live, and
 * Slack's API. The order calls arrive in, and the main app beside it, are thread-writer-bot.test.ts's.
 */

const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject>; COMPUTERS: DurableObjectNamespace; SLACK: DurableObjectNamespace<SlackDurableObject>; BLUE_CHANNEL_ENCRYPTION_KEY: string; ATTACHMENTS: R2Bucket };
const ONE = { bot: "cs_00000000000b0e01", attempt: "bsa_one", app: "A0ONE", user: "UBOTONE01", token: "xoxb-the-first-bots-token", signing: "the-first-signing-secret" };
const TWO = { bot: "cs_00000000000b0e02", attempt: "bsa_two", app: "A0TWO", user: "UBOTTWO02", token: "xoxb-the-second-bots-token", signing: "the-second-signing-secret" };
type Bot = typeof ONE;
/** Linked to usr_a, whose bots they are, and to usr_b; and someone whose Slack is not. */
const [ANA, BEN, STRANGER] = ["UANAPERS1", "UBENPERS1", "USTRANGE1"];

/** Slack's time, `n` after the test's first. */
const began = Math.floor(Date.now() / 1_000) - 900;
const at = (n: number) => `${began + n}.000100`;

/** Slack: each message, whose token wrote it and under what. */
let messages: { ts: string; auth: string | null; channel: string; root: string | undefined; text: string; open: boolean; to?: string }[] = [];
/** What people wrote. */
let written: { ts: string; user: string; channel: string; thread_ts?: string; text: string }[] = [];
let eyes: string[] = [];
let posted = 0;
/** The bytes put at Slack to be shared. */
let uploaded: string[] = [];
const CHART = "at_00000000000chart";
/** The token of the plan the bots' owner connected. */
const OWNERS_PLAN = "sk-ant-oat01-the-owners-third-plan-0123456789";
const logged: string[] = [];

// biome-ignore lint/suspicious/noExplicitAny: Slack's arguments, as they come
function land(method: string, auth: string | null, args: any): object {
  const said = () => (args.chunks ?? []).map((c: { text?: string }) => c.text ?? "").join("") || JSON.stringify(args.blocks ?? args.text ?? "");
  const at = messages.find((m) => m.ts === args.ts);
  switch (method) {
    case "conversations.info":
      return { ok: true, channel: args.channel.startsWith("D") ? { id: args.channel, is_im: true, user: args.channel === "D2" ? BEN : ANA } : { id: args.channel, name: "releases", is_channel: true, is_member: true, is_private: false, is_ext_shared: false, is_org_shared: false } };
    case "conversations.open":
      return { ok: true, channel: { id: args.users === BEN ? "D2" : "D1" } };
    case "conversations.replies": {
      const byBots = messages.map((m) => ({ ts: m.ts, channel: m.channel, thread_ts: m.root, user: auth === m.auth ? botOf(auth).user : "UOTHERBOT", bot_id: "B1", bot_profile: { name: "Other bot" }, text: m.text }));
      const all = [...written, ...byBots].filter((m) => m.channel === args.channel && (m.ts === args.ts || m.thread_ts === args.ts)).sort((a, b) => (a.ts < b.ts ? -1 : 1));
      return { ok: true, messages: all.filter((m) => m.ts === args.ts || (m.ts >= (args.oldest ?? "") && m.ts <= args.latest)).map(({ channel: _, ...m }) => ({ type: "message", ...m })) };
    }
    case "reactions.add":
    case "reactions.remove":
      eyes.push(`${method === "reactions.add" ? "on" : "off"} ${args.timestamp}`);
      return { ok: true };
    case "chat.startStream":
    case "chat.postEphemeral":
    case "chat.postMessage": {
      // docs.slack.dev, chat.startStream: outside a code channel only in a thread.
      if (method === "chat.startStream" && !args.thread_ts) return { ok: false, error: "invalid_thread_ts" };
      const ts = `${began + 500}.${String(++posted).padStart(6, "0")}`;
      messages.push({ ts, auth, channel: args.channel, root: args.thread_ts, text: said(), open: method === "chat.startStream", ...(args.user ? { to: args.user } : {}) });
      return method === "chat.postEphemeral" ? { ok: true, message_ts: ts } : { ok: true, ts };
    }
    case "chat.appendStream":
    case "chat.stopStream":
      if (args.chunks) at!.text += said();
      if (method === "chat.stopStream") at!.open = false;
      return { ok: true };
    case "chat.update":
      at!.text = said();
      return { ok: true };
    case "files.getUploadURLExternal":
      return { ok: true, upload_url: "https://files.slack.com/upload/v1/1", file_id: "F0CHART" };
    case "files.completeUploadExternal": {
      const [file] = typeof args.files === "string" ? JSON.parse(args.files) : args.files;
      const ts = `${began + 500}.${String(++posted).padStart(6, "0")}`;
      messages.push({ ts, auth, channel: args.channel_id, root: args.thread_ts, text: `${file.id} ${args.initial_comment}`, open: false });
      return { ok: true, files: [file] };
    }
    case "chat.delete":
      messages = messages.filter((m) => m !== at);
      return { ok: true };
    default:
      return { ok: true };
  }
}

const botOf = (auth: string | null): Bot => [ONE, TWO].find((b) => auth === `Bearer ${b.token}`)!;

beforeEach(() => {
  [messages, written, eyes, uploaded, logged.length] = [[], [], [], [], 0];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "files.slack.com") {
      uploaded.push(await request.text());
      return new Response("OK");
    }
    if (url.hostname !== "slack.com") return real(request);
    const text = request.method === "GET" ? url.search : await request.text();
    const auth = request.headers.get("authorization");
    // An earlier test's line, which goes out after its answer, is not this one's.
    if (past.has(auth!)) return Response.json({ ok: true, ts: at(0) });
    expect(botOf(auth), "whose token").toBeDefined();
    return Response.json(land(url.pathname.replace("/api/", ""), auth, text.startsWith("{") ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text))));
  });
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * A host that answers each turn with `Re: <what was written to it>`, in two pieces of live text and then the log's
 * events. A turn of the words "take your time" is open until `finish`: a message given to it meanwhile joins it.
 */
async function host(org: string): Promise<{ frames: string[]; inputs: string[]; finish(): void }> {
  const upgraded = await SELF.fetch(`https://managedagents.test/v1/computer/host?organizationId=${org}`, { headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken("test-computer-host-token-key", org)}` } });
  const socket = upgraded.webSocket!;
  socket.accept();
  const [frames, inputs]: string[][] = [[], []];
  const seqs = new Map<string, number>();
  const running = new Map<string, { turnId: string; lines: string[]; finish(): void }>();
  const send = (frame: object) => socket.send(JSON.stringify(frame));
  socket.addEventListener("message", ({ data }) => {
    frames!.push(String(data));
    const frame = JSON.parse(String(data));
    if (frame.t === "start") send({ t: "started", id: frame.id, sessionId: frame.session.sessionId, status: "idle" });
    if (frame.t !== "api") return;
    send({ t: "api-result", id: frame.id, result: { accepted: frame.idempotencyKey } });
    const { sessionId, turnId, input, ifBusy } = frame.params;
    inputs!.push(input);
    // Under the header that says who wrote it and where, and above what the thread said.
    const line = input.split("\n")[1];
    const epoch = frame.epoch ?? 1;
    const say = (type: string, body: object, turn = turnId) => {
      const seq = (seqs.get(sessionId) ?? 0) + 1;
      seqs.set(sessionId, seq);
      send({ t: "journal", sessionId, epoch, events: [{ id: `ev_${sessionId.slice(-6)}${seq}`, seq, createdAt: new Date().toISOString(), sessionId, turnId: turn, type, actor: null, data: body }] });
      return seq;
    };
    const open = running.get(sessionId);
    if (open && ifBusy === "steer") {
      const messageSeq = say("message.received", { input, delivery: "steered", messageId: turnId }, open.turnId);
      say("turn.steered", { messageSeq }, open.turnId);
      open.lines.push(line);
      return;
    }
    const lines = [line];
    const finish = () => {
      running.delete(sessionId);
      // What the runner says of a turn the managed model's provider refused for credits.
      const refused = () => (send({ t: "out-of-credits", sessionId }), void say("turn.completed", { refused: "credits" }));
      if (line.includes("no credits")) return refused();
      // The same of the platform's models alone: a member's own plan runs it.
      if (line.includes("spent key") && !JSON.stringify(frame.model).includes(OWNERS_PLAN)) return refused();
      if (line.includes("the chart")) say("attachment.shared", { attachment: { id: CHART, name: "chart.png", mimetype: "image/png", bytes: 5, external: null }, caption: "This week", title: null, alt: null, callId: null });
      const [blockId, text] = [`b_${turnId}`, `Re: ${lines.join(" + ")}`];
      const delta = (part: string, offset: number) => send({ t: "delta", sessionId, epoch, deltas: [{ type: "message.delta", turnId, data: { blockId, text: part }, offset, afterSeq: seqs.get(sessionId) }] });
      delta(text.slice(0, 4), 0);
      delta(text.slice(4), 4);
      say("message.completed", { blockId, text });
      say("turn.completed", {});
    };
    say("message.received", { input, delivery: "started" });
    say("turn.started", {});
    if (!line.includes("take your time")) return finish();
    running.set(sessionId, { turnId, lines, finish });
  });
  send({ t: "hello", protocol: 9, hostId: org, version: "test", sessions: [], features: ["published-bots"], profiles: [{ name: "claude-oauth", vars: ["token"], harness: { claude: {} } }, { name: "chatgpt", vars: ["token", "accountId"], harness: { codex: {} } }] });
  await vi.waitFor(() => expect(frames!.some((f) => JSON.parse(f).t === "welcome")).toBe(true), { timeout: 5_000 });
  return { frames: frames!, inputs: inputs!, finish: () => [...running.values()].forEach((t) => t.finish()) };
}

/** The line that says who can read a conversation. */
const readable = (m: { text: string }) => m.text.includes("can read this");

let orgs = 0;
/** What earlier worlds' bots call Slack with. */
const past = new Set<string>();
/** An organization of its own, with two published bots in its Slack, and its computer. `say`: someone writes in Slack, and it tells each bot's address of it. */
async function world() {
  const ORG = `org_botwhole${++orgs}`;
  // A conversation's log is found by its id, which follows from the bot's.
  for (const b of [ONE, TWO]) {
    b.bot = b.bot.replace(/^cs_./, `cs_${orgs}`);
    past.add(`Bearer ${b.token}`);
    b.token = b.token.replace(/token.*$/, `token-${orgs}`);
  }
  const org = bindings.ORGS.getByName(ORG);
  const ana: Principal = { org: ORG, subject: "usr_a", kind: "member", via: "slack", scopes: ["sessions:read", "sessions:write"], audiences: ["org", "member:usr_a"], admin: false, credential: { id: `slack:T1:${ANA}`, expiresAt: null } };
  await org.listBots(ana, {});
  await runInDurableObject(org, (_i, state) => {
    for (const { bot } of [ONE, TWO]) {
      publish(sqlOf(state.storage), bot, ORG);
      open(sqlOf(state.storage), bot);
    }
  });
  const slack = bindings.SLACK.getByName(ORG);
  await slack.forHost();
  const key = bindings.BLUE_CHANNEL_ENCRYPTION_KEY;
  const rows = await Promise.all(
    [ONE, TWO].map(async (b) => {
      const sealed = (value: string) => seal(value, key, "bot-slack-app", secretContext(ORG, b.bot, b.attempt));
      return [b.bot, b.attempt, began * 1_000 - 1_000, b.app, b.user, await sealed(b.token), await sealed(JSON.stringify({ client: "c", signing: b.signing }))] as const;
    }),
  );
  const inSlack = <T>(fn: (sql: ReturnType<typeof sqlOf>) => T) => runInDurableObject(slack, (_i, { storage }) => fn(sqlOf(storage)));
  await inSlack((sql) => {
    sql.exec("INSERT INTO settings (key, value) VALUES ('slackTeamId', 'T1'), ('slackTeamName', 'Acme')");
    sql.exec("INSERT INTO link (slack_user, member) VALUES (?, 'usr_a'), (?, 'usr_b')", ANA, BEN);
    for (const row of rows) sql.exec("INSERT INTO bot_apps (bot, attempt, name, state, since, started_by, app_id, team_id, bot_user, bot_token, secrets) VALUES (?, ?, 'Docs', 'active', ?, 'usr_a', ?, 'T1', ?, ?, ?)", ...row);
  });
  // biome-ignore lint/suspicious/noExplicitAny: the object's private parts that ask outside of it
  await runInDurableObject(bindings.COMPUTERS.getByName(ORG), ((computer: any) => {
    computer.bind(ORG);
    computer.admission = async () => ({ deliver: true });
    computer.wakeForApi = async () => undefined;
    computer.wiredRoute = computer.api.deps.routeSession;
    computer.api.deps.routeSession = async (session: unknown) => ({ session, model: { mode: "managed" } });
    computer.actors.live = () => ({ publish: async () => ({ head: "1" }) });
  }) as never);
  const machine = await host(ORG);

  const say = async (n: number, text: string, o: { channel?: string; thread?: number; user?: string; to?: Bot[] } = {}) => {
    const { channel = "C1", thread, user = ANA, to = [ONE] } = o;
    const message = { user, text, ts: at(n), ...(thread === undefined ? {} : { thread_ts: at(thread) }) };
    written.push({ ...message, channel });
    const direct = channel.startsWith("D");
    for (const b of to) {
      const raw = JSON.stringify({ type: "event_callback", event_id: `Ev${n}${b.app}`, api_app_id: b.app, team_id: "T1", event: { type: direct || !text.includes(b.user) ? "message" : "app_mention", channel, channel_type: direct ? "im" : "channel", ...message } });
      const now = Math.floor(Date.now() / 1_000);
      const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(b.signing), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`v0:${now}:${raw}`)));
      const signature = `v0=${[...mac].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
      const context = createExecutionContext();
      const url = `https://blue.test/v1/webhooks/computer/slack/apps/${await sealAddress("slack", { org: ORG, attempt: b.attempt }, key)}/events`;
      const res = await routeSlackPublic(new Request(url, { method: "POST", body: raw, headers: { "x-slack-request-timestamp": String(now), "x-slack-signature": signature } }), env as never, context);
      expect(res!.status).toBe(200);
      await waitOnExecutionContext(context);
    }
  };
  /** Every message the bots wrote, once each is finished, but for who can read it: `readable`'s. */
  const shown = async (...expected: { by: Bot; channel: string; under?: number; text: string; to?: string }[]) => {
    const now = () => messages.filter((m) => !readable(m)).map((m) => ({ by: botOf(m.auth).app, channel: m.channel, under: m.root, text: m.text, open: m.open, to: m.to }));
    const want = expected.map(({ by, channel, under, text, to }) => ({ by: by.app, channel, under: under === undefined ? undefined : at(under), text: expect.stringContaining(text), open: false, to }));
    await vi.waitFor(() => expect(now(), logged.slice(-12).join("\n")).toEqual(want), { timeout: 8_000, interval: 50 });
  };
  /** Billing, or the model's plan, refuses what is sent from now on; or takes it again. */
  // biome-ignore lint/suspicious/noExplicitAny: as above
  const refuse = (what: { credits?: boolean; model?: boolean }) => runInDurableObject(bindings.COMPUTERS.getByName(ORG), ((computer: any) => {
    computer.admission = async () => (what.credits ? { deliver: false, reason: "no_credits" } : { deliver: true });
    computer.api.deps.planRefusal = async () => (what.model ? "No model." : undefined);
  }) as never);
  /** The bot asks its owner for something, as Org tells it. */
  const asks = (needId: string, what = "Let Docs use <Linear>?") => slack.askOwner({ ...ana, kind: "platform" } as never, { bot: ONE.bot, owner: "usr_a", needId, what });
  const posts = vi.spyOn(ThreadWriterDurableObject.prototype, "post");
  /** The lines this world's writers were given, but for who can read it. */
  const byWriters = () => posts.mock.calls.filter(([post]) => post.org === ORG && !readable({ text: JSON.stringify(post.args) }));
  const became = (session: string, said: Parameters<SlackDurableObject["progress"]>[1]) => slack.progress(session, said);
  return { ...machine, org: ORG, say, shown, byWriters, asks, inSlack, refuse, became, machineIs: (session: string, state: "waking" | "ready" | "failed") => slack.notify({ kind: "machine", state, threadKeys: [], conversations: [session] }) };
}

it("answers a mention in its thread, and a direct message at top level or under the message it replies to", async () => {
  const w = await world();
  await w.say(1, `<@${ONE.user}> in a channel`);
  await w.shown({ by: ONE, channel: "C1", under: 1, text: "Re: in a channel" });
  // Without its name, in a thread that is its own.
  await w.say(5, "and then?", { thread: 1 });
  const answers = [{ by: ONE, channel: "C1", under: 1, text: "Re: in a channel" }, { by: ONE, channel: "C1", under: 1, text: "Re: and then?" }];
  await w.shown(...answers);
  await w.say(2, "directly", { channel: "D1" });
  await w.say(3, "in a thread there", { channel: "D1", thread: 2 });
  await w.say(4, "directly again", { channel: "D1" });
  await w.shown(
    ...answers,
    { by: ONE, channel: "D1", text: "Re: directly" },
    { by: ONE, channel: "D1", under: 2, text: "Re: in a thread there" },
    { by: ONE, channel: "D1", text: "Re: directly again" },
  );
  // 👀 from when it was told of a message until its turn began.
  await vi.waitFor(() => expect([...eyes].sort()).toEqual([1, 2, 3, 4, 5].flatMap((n) => [`off ${at(n)}`, `on ${at(n)}`]).sort()));
  for (const n of [1, 2, 3, 4, 5]) expect(eyes.indexOf(`on ${at(n)}`)).toBeLessThan(eyes.indexOf(`off ${at(n)}`));
  // The token is in no log and nowhere at the host, and nor is where it answers.
  for (const secret of [ONE.token, ONE.signing]) expect(logged.join("\n") + w.frames.join("\n")).not.toContain(secret);
  expect(w.frames.join("\n")).not.toContain(String(began).slice(0, -1));
}, 40_000);

it("answers in a place that was told it cannot reply, and says nothing of what was asked there before", async () => {
  const w = await world();
  await w.say(1, `<@${ONE.user}> the old question`, { to: [] });
  await w.inSlack((sql) => {
    sql.exec("INSERT INTO bot_heard (attempt, channel, ts, at) VALUES (?, 'C1', ?, ?)", ONE.attempt, at(1), Date.now());
    sql.exec("INSERT INTO bot_notices (attempt, place, at) VALUES (?, ?, ?)", ONE.attempt, `C1:${at(1)}`, Date.now());
  });
  await w.say(2, `<@${ONE.user}> the new one`, { thread: 1 });
  await w.shown({ by: ONE, channel: "C1", under: 1, text: "Re: the new one" });
  expect(w.inputs).toHaveLength(1);
  // It reads the old one above the new, as it never took it.
  expect(w.inputs[0]).toContain("the old question");
}, 40_000);

it("two bots in one thread each answer with their own token, and one goes on when the other is taken out of Slack", async () => {
  const w = await world();
  const both = [ONE, TWO];
  await w.say(1, `<@${ONE.user}> first`, { to: both });
  await w.shown({ by: ONE, channel: "C1", under: 1, text: "Re: first" });
  await w.say(600, `<@${TWO.user}> second`, { to: both, thread: 1 });
  const answers = [{ by: ONE, channel: "C1", under: 1, text: "Re: first" }, { by: TWO, channel: "C1", under: 1, text: "Re: second" }];
  await w.shown(...answers);
  // The second reads what the thread said before it was named, the other's answer too.
  expect(w.inputs[1]).toMatch(/second[\s\S]*first[\s\S]*\[an app\] Other bot: [\s\S]*Re: first/);
  await w.inSlack((sql) => sql.exec("UPDATE bot_apps SET state = 'failed', failure = 'removed_from_slack', bot_token = NULL WHERE attempt = ?", ONE.attempt));
  await w.say(601, "third", { to: [TWO], thread: 1 });
  await w.shown(...answers, { by: TWO, channel: "C1", under: 1, text: "Re: third" });
}, 40_000);

it("a message during a turn joins it, and is answered under that turn's root", async () => {
  const w = await world();
  await w.say(1, "take your time", { channel: "D1" });
  await vi.waitFor(() => expect(w.inputs).toHaveLength(1), { timeout: 5_000 });
  await w.say(2, "this too", { channel: "D1", thread: 1 });
  await vi.waitFor(() => expect(w.inputs).toHaveLength(2), { timeout: 5_000 });
  await vi.waitFor(() => expect(eyes.filter((e) => e.startsWith("off"))).toHaveLength(2), { timeout: 5_000 });
  w.finish();
  // At a direct message's top level Slack shows nothing live: what it does meanwhile is a message of its own.
  const answers = [{ by: ONE, channel: "D1", text: "Started" }, { by: ONE, channel: "D1", text: "Re: take your time + this too" }];
  await w.shown(...answers);
  await w.say(3, "after it", { channel: "D1", thread: 1 });
  await w.shown(...answers, { by: ONE, channel: "D1", under: 1, text: "Re: after it" });
}, 40_000);

it("says why it does not answer to that person alone, by the writer where the bot has one", async () => {
  const w = await world();
  const line = { by: ONE, channel: "C1", text: "Link it here", to: STRANGER };
  // The bot has no writer there yet.
  await w.say(1, `<@${ONE.user}> hello`, { user: STRANGER });
  await w.shown(line);
  expect(w.byWriters()).toHaveLength(0);
  await w.say(3, `<@${ONE.user}> what shipped?`);
  const answered = [line, { by: ONE, channel: "C1", under: 3, text: "Re: what shipped?" }];
  await w.shown(...answered);
  // And here it has one.
  await w.say(4, `<@${ONE.user}> and for me?`, { thread: 3, user: STRANGER });
  await w.shown(...answered, { ...line, under: 3 });
  expect(w.byWriters()).toHaveLength(1);
  // Slack never shows that line again to who looks for it: it is said once all the same, and holds back no answer.
  await w.say(5, "and then?", { thread: 3 });
  await w.shown(...answered, { ...line, under: 3 }, { by: ONE, channel: "C1", under: 3, text: "Re: and then?" });
}, 40_000);

it("says in its place that a message it took will not run, once for each, and takes 👀 off", async () => {
  const w = await world();
  const off = (...ns: number[]) => vi.waitFor(() => expect(eyes.filter((e) => e.startsWith("off")).sort()).toEqual(ns.map((n) => `off ${at(n)}`)), { timeout: 5_000 });
  await w.refuse({ credits: true });
  // No turn ran, so the bot has no writer in either place.
  await w.say(1, `<@${ONE.user}> what shipped?`);
  const said = [{ by: ONE, channel: "C1", under: 1, text: "no OpenComputer credits left" }];
  await w.shown(...said);
  await w.say(2, "directly", { channel: "D1" });
  said.push({ by: ONE, channel: "D1", text: "no OpenComputer credits left" } as never);
  await w.shown(...said);
  await w.refuse({ model: true });
  await w.say(3, "in a thread there", { channel: "D1", thread: 2 });
  said.push({ by: ONE, channel: "D1", under: 2, text: "I have no model to run on" });
  await w.shown(...said);
  await off(1, 2, 3);
  // And where it has one, a turn that the provider refused once it ran.
  await w.refuse({});
  await w.say(4, "hello", { channel: "D1" });
  said.push({ by: ONE, channel: "D1", text: "Re: hello" } as never);
  await w.shown(...said);
  await w.say(5, "no credits now", { channel: "D1", thread: 2 });
  said.push({ by: ONE, channel: "D1", under: 2, text: "no OpenComputer credits left" });
  await w.shown(...said);
  expect(w.byWriters()).not.toHaveLength(0);
  await off(1, 2, 3, 4, 5);
  expect(w.inputs).toHaveLength(2);
}, 40_000);

it.each([
  { model: "claude-opus-5-6", provider: "anthropic", route: { profile: "claude-oauth", vars: { token: "sk-ant-oat01-the-organizations-plan-0123456789" } } },
  { model: "gpt-6.3-astra", provider: "openai", route: { profile: "chatgpt", vars: { token: "the-organizations-login", accountId: "acct_org" } } },
])("out of credits, runs $model on the subscription its organization connected, and on no other member's own", async ({ model, provider, route }) => {
  const w = await world();
  // biome-ignore lint/suspicious/noExplicitAny: as above
  const inComputer = (fn: (computer: any, sql: SqlStorage) => unknown) => runInDurableObject(bindings.COMPUTERS.getByName(w.org), ((computer: any, state: DurableObjectState) => fn(computer, state.storage.sql)) as never);
  // The real admission of a turn and the real route, of a free organization billing refuses, where a member has a plan.
  await inComputer((computer, sql) => {
    computer.api.deps.routeSession = (session: object, ...rest: unknown[]) => computer.wiredRoute({ ...session, model }, ...rest);
    computer.api.deps.admitted = (row: object) => computer.admitSpend({ ...row, model });
    computer.access.models.forDelivery = async () => { throw new Error("a member's seat was asked"); };
    computer.knownPlan = async () => ({ plan: "free", known: true, trialEndsAt: null, haltedAt: null });
    computer.admission = async () => ({ deliver: false, reason: "no_credits" });
    computer.verifyFallback = async () => "unknown";
    connectAPlan(sql, BEN);
  });
  await w.say(1, `<@${ONE.user}> what shipped?`);
  const refused = { by: ONE, channel: "C1", under: 1, text: "/managed-agents/connections" };
  await w.shown(refused);
  expect(messages.find((m) => m.text.includes(refused.text))!.text).toMatch(/no OpenComputer credits left.*no Claude plan, ChatGPT plan or API key of its own.* nor a plan of my owner's.*An admin or my owner can connect one.*An admin can see to billing.*\/billing/);
  expect(w.inputs).toEqual([]);

  const added = await inComputer((computer) =>
    provider === "anthropic"
      ? computer.fallbacks.add(provider, "subscription", "Team", route.vars.token, "Ana")
      : computer.fallbacks.addChatgpt("Team", { accessToken: route.vars.token, refreshToken: "r", accountId: "acct_org", expiresAt: Date.now() + 3_600_000 }, "Ana"),
  );
  expect(added).toMatchObject({ ok: true });
  await w.say(2, `<@${ONE.user}> and now?`);
  await w.shown(refused, { by: ONE, channel: "C1", under: 2, text: "Re: and now?" });
  expect(w.frames.map((f) => JSON.parse(f)).filter((f) => f.t === "model").at(-1)).toMatchObject({ model: { mode: "profile", ...route } });
}, 40_000);

describe("a bot whose organization cannot pay, and whose owner has a plan", () => {
  /** The real admission and route, of an organization that connected nothing. The owner, in Slack too, has three plans in order, of which `serves` says whether the third can. */
  const owned = async (o: { billing: boolean; serves?: boolean }) => {
    const w = await world();
    const plan = { serves: o.serves !== false };
    // biome-ignore lint/suspicious/noExplicitAny: as above
    const inComputer = (fn: (computer: any, sql: SqlStorage) => unknown) => runInDurableObject(bindings.COMPUTERS.getByName(w.org), ((computer: any, state: DurableObjectState) => fn(computer, state.storage.sql)) as never);
    await inComputer((computer) => {
      const model = "claude-opus-5-5";
      computer.api.deps.routeSession = (session: object, ...rest: unknown[]) => computer.wiredRoute({ ...session, model }, ...rest);
      computer.api.deps.admitted = (row: object) => computer.admitSpend({ ...row, model });
      computer.knownPlan = async () => ({ plan: "pro", known: true, trialEndsAt: null, haltedAt: null });
      computer.admission = async () => (o.billing ? { deliver: true } : { deliver: false, reason: "no_credits" });
      computer.managedModel = async () => ({ route: { mode: "profile", profile: "openrouter", vars: { token: "the-platforms-key" }, key: "k" } });
      computer.userOf = (member: string) => member.replace("usr_", "user_");
      const { agents, models } = computer.access;
      agents.view = (user: string) => ({
        linkedSlackUser: { id: user === "user_a" ? ANA : BEN, name: "x", teamName: "Acme" },
        subscriptions: { codex: null, claude: user !== "user_a" ? null : { health: "limited", plans: [{ active: false }, { active: false }, { active: plan.serves }] } },
      });
      models.setHarness = () => undefined;
      models.harness = () => "claude";
      models.forDelivery = async ({ ownerId }: { ownerId: string }) => {
        expect(ownerId, "whose seat").toBe(ANA);
        return { reason: "subscription", route: { mode: "profile", profile: "claude-oauth", vars: { token: OWNERS_PLAN }, key: "s", owner: ANA } };
      };
    });
    /** The token each turn went to the host on. */
    const ranOn = () => w.frames.map((f) => JSON.parse(f)).filter((f) => f.t === "api").map((f) => f.model?.vars?.token);
    const legs = () => logged.filter((line) => line.includes("computer.bot_turn_refused")).map((line) => JSON.parse(line));
    return { ...w, inComputer, plan, ranOn, legs };
  };

  it("runs on it where billing refuses the organization", async () => {
    const w = await owned({ billing: false });
    await w.say(1, `<@${ONE.user}> spent key`);
    await w.shown({ by: ONE, channel: "C1", under: 1, text: "Re: spent key" });
    expect(w.ranOn()).toEqual([OWNERS_PLAN]);
  }, 40_000);

  it("runs a turn on it that the platform's provider refused for credits", async () => {
    const w = await owned({ billing: true });
    // The host says of the refusal beside the log's event, for the paywall.
    const heard: string[] = [];
    await w.inComputer((computer) => {
      computer.put("slackTeamId", "T1");
      const { outOfCredits, oweSlack } = computer;
      computer.outOfCredits = (key: string) => (heard.push("frame"), outOfCredits.call(computer, key));
      computer.oweSlack = (key: string, notice: object) => (heard.push(key), oweSlack.call(computer, key, notice));
    });
    await w.say(1, `<@${ONE.user}> spent key`);
    await w.shown({ by: ONE, channel: "C1", under: 1, text: "Re: spent key" });
    expect(w.ranOn()).toEqual(["the-platforms-key", OWNERS_PLAN]);
    // The next goes there at once.
    await w.say(2, `<@${ONE.user}> and now`);
    await w.shown({ by: ONE, channel: "C1", under: 1, text: "Re: spent key" }, { by: ONE, channel: "C1", under: 2, text: "Re: and now" });
    expect(w.ranOn()).toEqual(["the-platforms-key", OWNERS_PLAN, OWNERS_PLAN]);
    expect(w.legs()).toEqual([]);
    // No paywall is owed for it.
    expect(heard).toEqual(["frame"]);
    expect(await w.inComputer((computer) => computer.setting("billingPaywalled") ?? null)).toBeNull();
    // What the organization connects goes before the owner's plan, also while the platform is passed over.
    await w.inComputer((computer) => {
      computer.orgRoute = async () => ({ mode: "profile", profile: "anthropic", vars: { token: "the-organizations-key" }, key: "o" });
    });
    await w.say(3, `<@${ONE.user}> on its own`);
    await vi.waitFor(() => expect(w.ranOn().slice(3)).toEqual(["the-organizations-key"]), { timeout: 8_000 });
  }, 40_000);

  const refused = { by: ONE, channel: "C1", under: 1, text: "This did not run: my organization has no OpenComputer credits left" };
  const leg = (org: string, name: string) => ({ level: "info", event: "computer.bot_turn_refused", accountId: org, leg: name });

  it("ends a turn refused there too, and tries it no more", async () => {
    const w = await owned({ billing: true });
    await w.say(1, `<@${ONE.user}> no credits`);
    await w.shown(refused);
    await vi.waitFor(async () => expect(await w.inSlack((sql) => sql.exec("SELECT call FROM _owed"))).toEqual([]), { timeout: 5_000 });
    expect(w.ranOn()).toEqual(["the-platforms-key", OWNERS_PLAN]);
    expect(w.legs()).toEqual([leg(w.org, "provider")]);
  }, 40_000);

  it("leaves one on its organization's own key there", async () => {
    const w = await owned({ billing: true });
    await w.inComputer((computer) => {
      computer.orgRoute = async () => ({ mode: "profile", profile: "anthropic", vars: { token: "the-organizations-key" }, key: "o" });
    });
    await w.say(1, `<@${ONE.user}> spent key`);
    await w.shown(refused);
    expect(w.ranOn()).toEqual(["the-organizations-key"]);
    expect(w.legs()).toEqual([leg(w.org, "provider")]);
  }, 40_000);

  it.each([
    { name: "admission", billing: false, route: true, ranOn: [], text: refused.text },
    { name: "route", billing: true, route: false, ranOn: [], text: "This did not run: I have no model to run on" },
    { name: "provider", billing: true, route: true, ranOn: ["the-platforms-key"], text: refused.text },
  ])("where that plan cannot serve, logs that $name had nothing for the turn", async ({ name, billing, route, ranOn, text }) => {
    const w = await owned({ billing, serves: false });
    if (!route) await w.inComputer((computer) => {
      computer.managedModel = async () => ({ route: { mode: "refuse", reason: "No model." } });
    });
    await w.say(1, `<@${ONE.user}> spent key`);
    await w.shown({ ...refused, text });
    expect(w.ranOn()).toEqual(ranOn);
    expect(w.legs()).toEqual([leg(w.org, name)]);
  }, 40_000);
});

it.each(["refused", "gone", "deleted"] as const)("ends a bot notice when its writer is %s", async (outcome) => {
  const w = await world();
  await w.say(1, "hello", { channel: "D1" });
  await w.shown({ by: ONE, channel: "D1", text: "Re: hello" });
  if (outcome === "deleted") {
    await w.inSlack((sql) => sql.exec("UPDATE writer SET gone = 1"));
  } else {
    vi.mocked(ThreadWriterDurableObject.prototype.post).mockResolvedValue(outcome);
  }
  await w.say(2, "no credits now", { channel: "D1" });
  await vi.waitFor(async () => {
    expect(w.inputs).toHaveLength(2);
    expect(await w.inSlack((sql) => sql.exec("SELECT 1 FROM bot_notices WHERE place LIKE 'refused:%'"))).toHaveLength(1);
    expect(await w.inSlack((sql) => sql.exec("SELECT 1 FROM _owed WHERE call = 'botNotice'"))).toHaveLength(0);
  }, { timeout: 8_000 });
  expect(messages.some((m) => m.text.includes("no OpenComputer credits left"))).toBe(false);
  expect(w.byWriters()).toHaveLength(outcome === "deleted" ? 0 : 1);
  expect(logged.some((line) => line.includes("slack.bot_notice_refused") && line.includes(outcome === "deleted" ? "gone" : outcome))).toBe(true);
}, 40_000);

it("says once that its computer is starting to those who wait for it, and to nobody else", async () => {
  const w = await world();
  await w.say(1, "directly", { channel: "D1" });
  await w.shown({ by: ONE, channel: "D1", text: "Re: directly" });
  const answered = { by: ONE, channel: "D1", text: "Re: directly" };
  const session = (await w.inSlack((sql) => sql.exec<{ session_id: string }>("SELECT session_id FROM bot_place")))[0]!.session_id;
  await vi.waitFor(async () => expect(await w.inSlack((sql) => sql.exec("SELECT * FROM marks"))).toEqual([]));
  // Nobody waits.
  await w.machineIs(session, "waking");
  await w.inSlack((sql) => sql.exec("INSERT INTO marks (thread_key, ts, eyes, under) VALUES (?, ?, 1, NULL), (?, ?, 1, ?)", session, at(2), session, at(3), at(1)));
  await w.machineIs(session, "waking");
  await w.machineIs(session, "waking");
  const starting = { by: ONE, channel: "D1", under: 1, text: "My computer is starting" };
  await w.shown(answered, starting);
  await w.machineIs(session, "failed");
  await w.shown(answered, starting, { ...starting, text: "could not start" });
  // Up, and down again while they still wait: it is said again.
  await w.machineIs(session, "ready");
  await w.machineIs(session, "waking");
  await w.shown(answered, starting, { ...starting, text: "could not start" }, starting);
}, 40_000);

it("says once in each conversation who else can read it, under its first answer, and not to its owner alone", async () => {
  const w = await world();
  const lines = () => messages.filter(readable).map((m) => ({ channel: m.channel, under: m.root, text: m.text }));
  const answered = [{ by: ONE, channel: "C1", under: 1, text: "Re: in a channel" }, { by: ONE, channel: "D2", text: "Re: directly" }, { by: ONE, channel: "D1", text: "Re: as its owner" }];
  await w.say(1, `<@${ONE.user}> in a channel`);
  await w.shown(answered[0]!);
  await w.say(2, "directly", { channel: "D2", user: BEN });
  await w.shown(...answered.slice(0, 2));
  await w.say(3, "as its owner", { channel: "D1" });
  await w.shown(...answered);
  const said = [
    { channel: "C1", under: at(1), text: expect.stringMatching(/"context".*Anyone in <#C1> can read this thread, and so can /) },
    { channel: "D2", under: undefined, text: expect.stringMatching(/"context".* can read this chat\. /) },
  ];
  await vi.waitFor(() => expect(lines()).toEqual(said), { timeout: 8_000, interval: 50 });
  // Below the answer it is about.
  for (const { channel } of said) expect(messages.findIndex((m) => m.channel === channel && readable(m))).toBeGreaterThan(messages.findIndex((m) => m.channel === channel && m.text.includes("Re: ")));
  await w.say(4, "and then?", { thread: 1 });
  await w.say(5, "again", { channel: "D2", user: BEN });
  await w.shown(...answered, { by: ONE, channel: "C1", under: 1, text: "Re: and then?" }, { by: ONE, channel: "D2", text: "Re: again" });
  // Owed under each answer until its writer says that it is there.
  await vi.waitFor(async () => expect(await w.inSlack((sql) => sql.exec("SELECT DISTINCT readers, answered FROM bot_place"))).toEqual([{ readers: "", answered: 1 }]), { timeout: 8_000, interval: 50 });
  expect(lines()).toEqual(said);
}, 40_000);

it("says who else can read it under the next answer when the writer lost the line, and then no more", async () => {
  const post = ThreadWriterDurableObject.prototype.post;
  const w = await world();
  const lines = () => messages.filter(readable).length;
  const owed = () => w.inSlack((sql) => sql.exec("SELECT 1 FROM _owed WHERE grp LIKE '%:readers:%'").length);
  const kept = () => w.inSlack((sql) => sql.exec<{ readers: string }>("SELECT readers FROM bot_place")[0]!.readers);
  let lost = 0;
  vi.spyOn(ThreadWriterDurableObject.prototype, "post").mockImplementation(async function (this: ThreadWriterDurableObject, input) {
    if (!readable({ text: JSON.stringify(input.args) }) || lost > 0) return post.call(this, input);
    lost++;
    return "taken";
  });
  const answers: { by: Bot; channel: string; text: string }[] = [];
  const answer = async (n: number) => {
    await w.say(n, `message ${n}`, { channel: "D2", user: BEN });
    answers.push({ by: ONE, channel: "D2", text: `Re: message ${n}` });
    await w.shown(...answers);
  };
  await answer(1);
  await vi.waitFor(async () => expect([lost, await owed()]).toEqual([1, 0]), { timeout: 8_000, interval: 50 });
  expect([lines(), await kept()]).toEqual([0, expect.stringContaining("can read this chat")]);
  await answer(2);
  await vi.waitFor(() => expect(lines()).toBe(1), { timeout: 8_000, interval: 50 });
  await answer(3);
  await vi.waitFor(async () => expect(await kept()).toBe(""), { timeout: 8_000, interval: 50 });
  expect(lines()).toBe(1);
}, 40_000);

it("asks its owner in their direct message, once, with a link and nothing to press that Slack would tell us of", async () => {
  const w = await world();
  await w.asks("need_1");
  await w.asks("need_1");
  const ask = { by: ONE, channel: "D1", text: "Let Docs use &lt;Linear&gt;?" };
  await w.shown(ask);
  const [, actions] = JSON.parse(messages[0]!.text);
  expect(actions.elements).toEqual([{ type: "button", text: { type: "plain_text", text: "Open in OpenComputer" }, url: expect.stringMatching(new RegExp(`^https?://[^/]+/computer/work/t/${ONE.bot}$`)) }]);
  // Where they talk to it already, by its writer.
  await w.say(1, "directly", { channel: "D1" });
  await w.shown(ask, { by: ONE, channel: "D1", text: "Re: directly" });
  await w.asks("need_2");
  await w.shown(ask, { by: ONE, channel: "D1", text: "Re: directly" }, ask);
  expect(w.byWriters()).toHaveLength(1);
  // Its owner is not linked, then the bot is out of Slack: the ask is in the app alone.
  await w.inSlack((sql) => sql.exec("DELETE FROM link WHERE member = 'usr_a'"));
  await w.asks("need_3");
  await w.inSlack((sql) => sql.exec("INSERT INTO link (slack_user, member) VALUES (?, 'usr_a')", ANA));
  await w.inSlack((sql) => sql.exec("UPDATE bot_apps SET bot_token = NULL WHERE attempt = ?", ONE.attempt));
  await w.asks("need_4");
  expect(await w.inSlack((sql) => sql.exec<{ place: string }>("SELECT place FROM bot_notices ORDER BY place").map((r) => r.place))).toEqual(["ask:need_1", "ask:need_2"]);
}, 40_000);

it("cuts an ask to what Slack takes in a block, at no half of an escape, and has Slack read no link or mention in it", async () => {
  const w = await world();
  await w.asks("need_long", "<".repeat(1_000));
  await w.shown({ by: ONE, channel: "D1", text: "&lt;" });
  const [{ text }] = JSON.parse(messages[0]!.text);
  expect(text).toEqual({ type: "mrkdwn", text: `${"&lt;".repeat(749)}…`, verbatim: true });
}, 40_000);

it("says once that a turn was refused, however often it is told, and nothing where it does not know the thread", async () => {
  const w = await world();
  await w.say(1, `<@${ONE.user}> in a channel`);
  const answer = { by: ONE, channel: "C1", under: 1, text: "Re: in a channel" };
  await w.shown(answer);
  await vi.waitFor(() => expect(messages.filter(readable)).toHaveLength(1), { timeout: 5_000 });
  const session = (await w.inSlack((sql) => sql.exec<{ session_id: string }>("SELECT session_id FROM bot_place")))[0]!.session_id;
  const refused = (turnId: string) => [{ is: "began" as const, seq: 90, turnId }, { is: "ended" as const, seq: 91, turnId, refused: "credits" }] as never;
  await w.became(session, refused("tn_again"));
  await w.became(session, refused("tn_again"));
  const said = [answer, { ...answer, text: "This did not run" }];
  await w.shown(...said);
  // As every place and waiting message was before it was kept where they are answered.
  await w.inSlack((sql) => {
    sql.exec("UPDATE bot_place SET under = NULL");
    sql.exec("INSERT INTO marks (thread_key, ts, eyes) VALUES (?, ?, 1)", session, at(2));
  });
  await w.became(session, refused("tn_before"));
  await w.machineIs(session, "failed");
  expect(await w.inSlack((sql) => sql.exec("SELECT call FROM _owed"))).toEqual([]);
  await w.shown(...said);
}, 40_000);

it("shows a file its agent sends in the thread that asked, and in a direct message at top level", async () => {
  const w = await world();
  // The test's Worker has a bucket and no key for its URLs, which is how a deployment says that it stores files.
  const open = ThreadWriterDurableObject.prototype.open;
  // biome-ignore lint/suspicious/noExplicitAny: the writer's environment is its own
  vi.spyOn(ThreadWriterDurableObject.prototype, "open").mockImplementation(function (this: any, input) {
    this.env = { ...this.env, ATTACHMENTS_URL_KEY: "test-attachments-url-key" };
    return open.call(this, input);
  });
  const stored = async (n: number) => {
    await vi.waitFor(() => expect(w.inputs).toHaveLength(n), { timeout: 5_000 });
    const sessions = await w.inSlack((sql) => sql.exec<{ session_id: string }>("SELECT session_id FROM bot_place"));
    for (const { session_id } of sessions) await bindings.ATTACHMENTS.put(attachmentKey(w.org, session_id, CHART), "chart");
  };
  await w.say(1, `<@${ONE.user}> the chart`);
  // The log says that a file is shared before its bytes are stored.
  await stored(1);
  const files = () => messages.filter((m) => m.text.startsWith("F0CHART")).map((m) => [botOf(m.auth).app, m.channel, m.root, m.text]);
  const inChannel = [ONE.app, "C1", at(1), "F0CHART This week"];
  await vi.waitFor(() => expect(files()).toEqual([inChannel]), { timeout: 8_000 });
  await w.say(2, "the chart here", { channel: "D1" });
  await stored(2);
  await vi.waitFor(() => expect(files()).toEqual([inChannel, [ONE.app, "D1", undefined, "F0CHART This week"]]), { timeout: 8_000 });
  // The answer comes as well, before the file or after it: the file waits for its bytes.
  await vi.waitFor(() => expect(messages.map((m) => m.text)).toEqual(expect.arrayContaining(["Re: the chart", expect.stringContaining("Re: the chart here")])), { timeout: 8_000 });
  expect(uploaded).toEqual(["chart", "chart"]);
}, 40_000);

it("says once in a thread that there are no credits, until a turn runs there", async () => {
  const w = await world();
  await w.refuse({ credits: true });
  const line = { by: ONE, channel: "C1", under: 1, text: "no OpenComputer credits left" };
  const off = (n: number) => vi.waitFor(() => expect(eyes).toContain(`off ${at(n)}`), { timeout: 5_000 });
  await w.say(1, `<@${ONE.user}> what shipped?`);
  await w.shown(line);
  await w.say(2, `<@${ONE.user}> hello?`, { thread: 1 });
  await off(2);
  await w.shown(line);
  await w.refuse({});
  await w.say(3, `<@${ONE.user}> and now?`, { thread: 1 });
  const answer = { ...line, text: "Re: and now?" };
  await w.shown(line, answer);
  // It ran, so the next time is news.
  await off(3);
  await w.refuse({ credits: true });
  await w.say(4, `<@${ONE.user}> again`, { thread: 1 });
  await w.shown(line, answer, line);
}, 40_000);

it("keeps a notice owed while its writer is claimed and not opened, and says it by the writer once it is", async () => {
  const w = await world();
  const open = ThreadWriterDurableObject.prototype.open;
  let opens = true;
  vi.spyOn(ThreadWriterDurableObject.prototype, "open").mockImplementation(function (this: ThreadWriterDurableObject, input) {
    return opens ? open.call(this, input) : Promise.reject(new Error("not yet"));
  });
  opens = false;
  await w.say(1, "hello", { channel: "D1" });
  await vi.waitFor(async () => expect(await w.inSlack((sql) => sql.exec("SELECT 1 FROM writer WHERE id IS NOT NULL"))).toHaveLength(1), { timeout: 8_000 });
  await w.refuse({ credits: true });
  await w.say(2, "directly", { channel: "D1" });
  // Neither dropped nor sent past the writer.
  await vi.waitFor(async () => expect(await w.inSlack((sql) => sql.exec("SELECT 1 FROM _owed WHERE call = 'botNotice' AND tries > 0"))).toHaveLength(1), { timeout: 8_000 });
  expect(messages.some((m) => m.text.includes("no OpenComputer credits left"))).toBe(false);
  expect(logged.some((line) => line.includes("slack.bot_notice_refused"))).toBe(false);
}, 40_000);
