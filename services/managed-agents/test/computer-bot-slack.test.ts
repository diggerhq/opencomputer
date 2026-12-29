import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { secretContext } from "../src/actors/slack/bot-apps.js";
import type { SlackDurableObject } from "../src/actors/slack/durable-object.js";
import type { Principal } from "../src/auth/principal.js";
import { seal } from "../src/crypto/seal.js";
import { sqlOf } from "../src/durable/sql.js";
import { open, publish } from "./published-bot.js";

/**
 * A message a published bot takes in Slack, to its answer there (work 218, E2·W): the real Org, session log, Computer,
 * Slack object and thread writer. Stand-ins: the host at the end of its socket, billing, the model's route, Live, and
 * Slack's API. The order calls arrive in, and the main app beside it, are thread-writer-bot.test.ts's.
 */

const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject>; COMPUTERS: DurableObjectNamespace; SLACK: DurableObjectNamespace<SlackDurableObject>; BLUE_CHANNEL_ENCRYPTION_KEY: string };
const [ORG, BOT, TOKEN] = ["org_botwhole", "cs_00000000000b0e01", "xoxb-the-bots-token"];

/** Slack: each message, whose token wrote it and under what. */
let messages: { ts: string; auth: string | null; channel: string; root: string | undefined; text: string; open: boolean }[] = [];
let auths: Set<string | null>;
const logged: string[] = [];

// biome-ignore lint/suspicious/noExplicitAny: Slack's arguments, as they come
function land(method: string, auth: string | null, args: any): object {
  const said = () => (args.chunks ?? []).map((c: { text?: string }) => c.text ?? "").join("") || JSON.stringify(args.blocks ?? args.text ?? "");
  const at = messages.find((m) => m.ts === args.ts);
  switch (method) {
    case "chat.startStream":
    case "chat.postMessage": {
      // docs.slack.dev, chat.startStream: outside a code channel only in a thread.
      if (method === "chat.startStream" && !args.thread_ts) return { ok: false, error: "invalid_thread_ts" };
      const ts = `1798545700.${String(messages.length + 1).padStart(6, "0")}`;
      messages.push({ ts, auth, channel: args.channel, root: args.thread_ts, text: said(), open: method === "chat.startStream" });
      return { ok: true, ts };
    }
    case "chat.appendStream":
    case "chat.stopStream":
      if (args.chunks) at!.text += said();
      if (method === "chat.stopStream") at!.open = false;
      return { ok: true };
    case "chat.update":
      at!.text = said();
      return { ok: true };
    default:
      return { ok: true };
  }
}

beforeEach(() => {
  [messages, auths] = [[], new Set()];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "slack.com") return real(request);
    const text = await request.text();
    const auth = request.headers.get("authorization");
    auths.add(auth);
    return Response.json(land(url.pathname.replace("/api/", ""), auth, text.startsWith("{") ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text))));
  });
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A host that answers each turn with `Re: <its input>`, in two pieces of live text and then the log's events. */
async function host(): Promise<{ frames: string[] }> {
  const upgraded = await SELF.fetch(`https://managedagents.test/v1/computer/host?organizationId=${ORG}`, { headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken("test-computer-host-token-key", ORG)}` } });
  const socket = upgraded.webSocket!;
  socket.accept();
  const frames: string[] = [];
  const seqs = new Map<string, number>();
  const send = (frame: object) => socket.send(JSON.stringify(frame));
  socket.addEventListener("message", ({ data }) => {
    frames.push(String(data));
    const frame = JSON.parse(String(data));
    if (frame.t === "start") send({ t: "started", id: frame.id, sessionId: frame.session.sessionId, status: "idle" });
    if (frame.t !== "api") return;
    send({ t: "api-result", id: frame.id, result: { accepted: frame.idempotencyKey } });
    const { sessionId, turnId, input } = frame.params;
    const epoch = frame.epoch ?? 1;
    const say = (type: string, body: object) => {
      const seq = (seqs.get(sessionId) ?? 0) + 1;
      seqs.set(sessionId, seq);
      send({ t: "journal", sessionId, epoch, events: [{ id: `ev_${sessionId.slice(-6)}${seq}`, seq, createdAt: new Date().toISOString(), sessionId, turnId, type, actor: null, data: body }] });
    };
    const blockId = `b_${turnId}`;
    const delta = (text: string, offset: number) => send({ t: "delta", sessionId, epoch, deltas: [{ type: "message.delta", turnId, data: { blockId, text }, offset, afterSeq: seqs.get(sessionId) }] });
    say("message.received", { input });
    delta("Re: ", 0);
    delta(input, 4);
    say("message.completed", { blockId, text: `Re: ${input}` });
    say("turn.completed", {});
  });
  send({ t: "hello", protocol: 9, hostId: ORG, version: "test", sessions: [], features: ["published-bots"] });
  await vi.waitFor(() => expect(frames.some((f) => JSON.parse(f).t === "welcome")).toBe(true), { timeout: 5_000 });
  return { frames };
}

it("a message a published bot takes in Slack is answered there with its token: in a channel's thread, and in a direct message at top level and under a root", async () => {
  const org = bindings.ORGS.getByName(ORG);
  const ana: Principal = { org: ORG, subject: "usr_a", kind: "member", via: "slack", scopes: ["sessions:read", "sessions:write"], audiences: ["org", "member:usr_a"], admin: false, credential: { id: "slack:T1:UANA", expiresAt: null } };
  await org.listBots(ana, {});
  await runInDurableObject(org, (_i, state) => {
    publish(sqlOf(state.storage), BOT, ORG);
    open(sqlOf(state.storage), BOT);
  });
  const slack = bindings.SLACK.getByName(ORG);
  await slack.forHost();
  const sealed = await seal(TOKEN, bindings.BLUE_CHANNEL_ENCRYPTION_KEY, "bot-slack-app", secretContext(ORG, BOT, "at_1"));
  await runInDurableObject(slack, (_i, { storage: { sql } }) => {
    sql.exec("INSERT INTO settings (key, value) VALUES ('slackTeamId', 'T1'), ('slackTeamName', 'Acme')");
    sql.exec("INSERT INTO bot_apps (bot, attempt, name, state, since, started_by, app_id, team_id, bot_user, bot_token) VALUES (?, 'at_1', 'Docs', 'active', 1, 'usr_a', 'A0BOT', 'T1', 'UBOT', ?)", BOT, sealed);
  });
  // biome-ignore lint/suspicious/noExplicitAny: the object's private parts that ask outside of it
  await runInDurableObject(bindings.COMPUTERS.getByName(ORG), ((computer: any) => {
    computer.bind(ORG);
    computer.admission = async () => ({ deliver: true });
    computer.wakeForApi = async () => undefined;
    computer.api.deps.routeSession = async (session: unknown) => ({ session, model: { mode: "managed" } });
    computer.actors.live = () => ({ publish: async () => ({ head: "1" }) });
  }) as never);
  const { frames } = await host();

  const take = async (n: number, text: string, at: { channel: string; thread: string | null; root?: string }) => {
    expect(await org.takeFromSlack(ana, { bot: BOT, team: "T1", text, id: `tn_00000000000${n}`, ...at })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(messages.map((m) => [m.text.includes(`Re: ${text}`), m.open]).at(n - 1), JSON.stringify({ messages, frames: frames.map((f) => f.slice(0, 400)), logged: logged.slice(-15) }, null, 1)).toEqual([true, false]), { timeout: 8_000, interval: 50 });
  };
  await take(1, "in a channel", { channel: "C1", thread: "1798545600.000100" });
  await take(2, "directly", { channel: "D1", thread: null });
  await take(3, "in a thread there", { channel: "D1", thread: null, root: "1798545600.000200" });
  await take(4, "directly again", { channel: "D1", thread: null });
  expect(messages.map((m) => [m.channel, m.root])).toEqual([["C1", "1798545600.000100"], ["D1", undefined], ["D1", "1798545600.000200"], ["D1", undefined]]);
  // With the bot's token alone, which is in no log and nowhere at the host, and nor is where it answers.
  expect([...auths]).toEqual([`Bearer ${TOKEN}`]);
  expect(logged.join("\n")).not.toContain(TOKEN);
  for (const secret of [TOKEN, "1798545600", "UANA"]) expect(frames.join("\n")).not.toContain(secret);
}, 40_000);
