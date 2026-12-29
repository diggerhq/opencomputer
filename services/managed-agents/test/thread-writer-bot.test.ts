import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadOpen, ThreadState } from "../src/actors/thread-writer/contract.js";
import { cursor } from "../src/durable/cursor.js";
import { sqlite } from "./fixtures/sqlite.js";

/**
 * A published bot's conversation written by its thread's writer (work 218, E2·W), over a Slack that keeps what lands,
 * by the token it came with: the production object, dispatch and Slack client, and only the runtime, the
 * organization's Slack object and Slack itself are stand-ins.
 */

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: DurableObjectState, public env: unknown) {}
  },
}));

const START = Date.parse("2026-12-29T12:00:00Z");
const ROOT = "1798545600.000100";
const TOKENS: Record<string, string> = { main: "token-main", th_docs: "token-docs", th_ops: "token-ops" };

type Args = Record<string, any>; // biome-ignore lint/suspicious/noExplicitAny: Slack's arguments, as they come
interface Landed { at: number; token: string; method: string; args: Args }
interface Message { ts: string; token: string; root: string | undefined; text: string; blocks?: unknown; open: boolean; metadata?: unknown; user: string }

class FakeSlack {
  calls: Landed[] = [];
  messages: Message[] = [];
  /** Methods whose next call lands and whose answer is lost. */
  lose: string[] = [];
  /** How long Slack takes to answer. */
  takes = 0;
  private n = 0;

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = url.pathname.split("/").at(-1)!;
    const token = new Headers(init?.headers).get("authorization")!.replace("Bearer ", "");
    const args: Args = init?.body ? JSON.parse(String(init.body)) : Object.fromEntries(url.searchParams);
    this.calls.push({ at: Date.now() - START, token, method, args });
    const answer = this.land(token, method, args);
    if (this.takes) await new Promise((resolve) => setTimeout(resolve, this.takes));
    if (this.lose[0] === method) {
      this.lose.shift();
      throw new TypeError("connection reset");
    }
    return Response.json(answer);
  };

  private land(token: string, method: string, args: Args): Args {
    const at = this.messages.find((m) => m.ts === args.ts && m.token === token);
    const said = (chunks: Args[] = []) => chunks.map((c) => c.text ?? "").join("");
    const make = (m: Partial<Message>) => {
      const ts = `${Math.floor(Date.now() / 1_000)}.${String(++this.n).padStart(6, "0")}`;
      this.messages.push({ ts, token, user: `U-${token}`, root: args.thread_ts, text: "", open: false, ...m });
      return { ok: true, ts };
    };
    switch (method) {
      case "chat.startStream":
        // docs.slack.dev, chat.startStream: outside a code channel only in a thread.
        return args.thread_ts ? make({ text: said(args.chunks), blocks: args.chunks, open: true }) : { ok: false, error: "invalid_thread_ts" };
      case "chat.appendStream":
      case "chat.stopStream":
        if (!at?.open) return { ok: false, error: "message_not_in_streaming_state" };
        at.text += said(args.chunks);
        if (method === "chat.stopStream") at.open = false;
        return { ok: true };
      case "chat.postMessage":
        return make({ text: JSON.stringify(args.blocks ?? args.text), metadata: args.metadata });
      case "chat.update":
        if (!at) return { ok: false, error: "message_not_found" };
        at.text = JSON.stringify(args.blocks ?? args.text);
        return { ok: true };
      case "agents.sessions.setStatus":
        return args.thread_ts ? { ok: true } : { ok: false, error: "invalid_thread_ts" };
      case "conversations.replies":
        return { ok: true, messages: this.messages.filter((m) => m.root === args.ts) };
      case "conversations.history":
        return { ok: true, messages: this.messages.filter((m) => m.root === undefined) };
      default:
        return { ok: true };
    }
  }

  /** What a person reads: who wrote it, under which message, and its numbered words. */
  get shown() {
    return this.messages.map((m) => ({ token: m.token, root: m.root, words: (m.text.match(/w\d+/g) ?? []).join(" "), open: m.open }));
  }
  of = (method: string) => this.calls.filter((c) => c.method === method);
}

const slack = new FakeSlack();
let lines: Args[] = [];
const waited: Promise<unknown>[] = [];

/** The organization's Slack object, as the writer asks it for its app's token. */
const organization = {
  forHost: vi.fn(async () => ({ slack: { botToken: TOKENS.main, botUserId: `U-${TOKENS.main}` } })),
  botAppToken: vi.fn(async (bot: string, team: string) => (team === "T1" && TOKENS[bot] ? { token: TOKENS[bot], user: `U-${TOKENS[bot]}` } : null)),
};

/** One writer's object, and the session's frames as its Computer tells them. */
class Writer {
  private db = sqlite();
  private seq = 0;
  private dispatched = 0;
  private instance = 0;
  private log: { id: string; seq: number; type: string; turnId: string; data: unknown }[] = [];
  private object!: { open(o: ThreadOpen): Promise<void>; events(i: unknown): Promise<void>; deltas(i: unknown): Promise<void>; committed(i: unknown): Promise<void>; state(): Promise<ThreadState | null> };
  constructor(readonly session: string, readonly thread: ThreadOpen["surface"]["thread"]) {}

  async wake(): Promise<this> {
    const { ThreadWriterDurableObject } = await import("../src/actors/thread-writer/durable-object.js");
    // The object before this one is gone: it reads and writes nothing more.
    const mine = ++this.instance;
    const run = (query: string, args: unknown[]) => {
      if (mine !== this.instance) throw new Error("evicted");
      return this.db.exec(query, ...args);
    };
    const storage = {
      sql: { exec: (query: string, ...args: unknown[]) => ({ toArray: () => run(query, args) }) },
      transactionSync: this.db.transaction,
      setAlarm: vi.fn(),
      deleteAlarm: vi.fn(),
    };
    const log = {
      events: async ({ after }: { after: string }) => {
        const [, seq] = cursor.read("e", after) as [number, number];
        return { ok: true, events: this.log.filter((e) => e.seq > seq), hasMore: false, cursor: cursor.encode("e", [1, this.seq]) };
      },
    };
    const env = { SLACK: { getByName: () => organization }, SESSION_LOG: { idFromName: (n: string) => n, get: () => log, getByName: () => log } };
    this.object = new ThreadWriterDurableObject({ storage, waitUntil: (p: Promise<unknown>) => waited.push(p) } as unknown as DurableObjectState, env as never) as never;
    return this;
  }

  state = () => this.object.state();

  open(turn: string, asked?: ThreadOpen["asked"]): Promise<void> {
    return this.object.open({
      org: "org_1", machine: "m_1", session: this.session, surface: { id: "sf_1", thread: this.thread }, epoch: 1, dispatched: ++this.dispatched, head: this.seq, seq: this.seq, turnId: turn,
      about: { facts: { key: this.session, mode: "default", cwd: "/w" }, title: "A question", starter: "U-first" }, ...(asked ? { asked } : {}),
    });
  }

  event = (turn: string, type: string, data: unknown) => this.together([[turn, type, data]]);

  async together(events: [turn: string, type: string, data: unknown][]) {
    const batch = events.map(([turnId, type, data]) => ({ id: `ev_${++this.seq}`, seq: this.seq, type, turnId, data }));
    this.log.push(...batch);
    await this.object.events({ session: this.session, epoch: 1, events: batch });
    await this.object.committed({ session: this.session, epoch: 1, seq: this.seq });
    await tick(20);
  }

  /** A turn that says `from`..`to`, a word each 100 ms, and ends. */
  async answer(turn: string, input: string, from: number, to: number) {
    await this.event(turn, "message.received", { input });
    let text = "";
    for (let n = from; n <= to; n++) {
      await this.object.deltas({ session: this.session, epoch: 1, deltas: [{ type: "message.delta", turnId: turn, data: { blockId: `b-${turn}`, text: `w${n} ` }, offset: text.length, afterSeq: this.seq }] });
      text += `w${n} `;
      await tick(100);
    }
    await this.event(turn, "message.completed", { blockId: `b-${turn}`, text });
    await this.event(turn, "turn.completed", {});
    await tick(5_000);
  }
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const words = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `w${from + i}`).join(" ");
const channel = (bot?: string) => ({ team: "T1", channel: "C1", ts: ROOT, ...(bot ? { bot } : {}) });
/** What the thread shows of the session: what was said last, by itself or with the end of a message. */
const status = (root: string) =>
  slack.calls
    .flatMap(({ method, args }) => {
      if (method === "agents.sessions.setStatus") return args.thread_ts === root ? [args.status] : [];
      return method === "chat.stopStream" && args.session_status && slack.messages.find((m) => m.ts === args.ts)?.root === root ? [args.session_status] : [];
    })
    .at(-1);
const direct = { team: "T1", channel: "D1", ts: null, bot: "th_docs" };

beforeEach(async () => {
  Object.assign(slack, { calls: [], messages: [], lose: [], takes: 0 });
  lines = [];
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: START });
  vi.stubGlobal("fetch", slack.fetch);
  vi.spyOn(console, "warn").mockImplementation((l) => void lines.push(JSON.parse(String(l))));
  vi.spyOn(console, "log").mockImplementation((l) => void lines.push(JSON.parse(String(l))));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a published bot's thread", () => {
  it("is written with the bot's token from its first word, while the main app's writer of the same thread only shadows", async () => {
    const main = await new Writer("cs_main", channel()).wake();
    const bot = await new Writer("cs_docs", channel("th_docs")).wake();
    await main.open("t1");
    await bot.open("t1", [{ turn: "t1", root: ROOT, person: "U-ann" }]);
    await Promise.all([main.answer("t1", "[Slack: from Ann (<@U1>) in #eng, mentions you]\nhello", 101, 120), bot.answer("t1", "hello", 1, 20)]);
    expect(slack.shown).toEqual([{ token: "token-docs", root: ROOT, words: words(1, 20), open: false }]);
    expect(new Set(slack.calls.map((c) => c.token))).toEqual(new Set(["token-docs"]));
    expect(slack.of("chat.startStream")[0]!.args).toMatchObject({ channel: "C1", thread_ts: ROOT, recipient_user_id: "U-ann", recipient_team_id: "T1" });
    // The main app's makes its calls as it always did, to nobody: its runner writes the thread.
    const shadow = lines.filter((l) => l.event === "shadow.call").map((l) => l.method);
    expect(shadow).toEqual(expect.arrayContaining(["chat.startStream", "chat.stopStream"]));
    expect([(await main.state())!.holder, (await bot.state())!.holder]).toEqual(["runner", "platform"]);
    expect(organization.forHost).not.toHaveBeenCalled();
    expect(JSON.stringify(lines)).not.toContain("token-");
  });

  it("is each bot's own: two in one thread write with their own tokens", async () => {
    const [docs, ops] = [await new Writer("cs_docs", channel("th_docs")).wake(), await new Writer("cs_ops", channel("th_ops")).wake()];
    await Promise.all([docs.open("t1", [{ turn: "t1" }]), ops.open("t1", [{ turn: "t1" }])]);
    await Promise.all([docs.answer("t1", "hi", 1, 9), ops.answer("t1", "hi", 11, 19)]);
    expect(slack.shown.map(({ token, words }) => [token, words]).sort()).toEqual([["token-docs", words(1, 9)], ["token-ops", words(11, 19)]]);
  });

  it("sends nothing while the bot's app is not in the workspace, and never as the main app", async () => {
    const bot = await new Writer("cs_gone", channel("th_gone")).wake();
    await bot.open("t1", [{ turn: "t1" }]);
    await bot.answer("t1", "hi", 1, 5);
    expect(slack.calls).toEqual([]);
    expect(organization.forHost).not.toHaveBeenCalled();
  });
});

describe("a direct message, which has one writer", () => {
  it("is answered at its top level by a message posted at once and edited every 1.2 s, and under a root by a stream", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("t1", [{ turn: "t1", person: "U-ann" }]);
    await dm.answer("t1", "hello", 1, 40);
    const top = slack.calls.splice(0);
    expect(slack.shown).toEqual([{ token: "token-docs", root: undefined, words: words(1, 40), open: false }]);
    expect(top.some((c) => c.args.thread_ts || /Stream|setStatus/.test(c.method))).toBe(false);
    const edits = top.filter((c) => /^chat\./.test(c.method)).map((c) => c.at);
    // No wait is put before the first words, and none is asked of Slack more often than its edits allow.
    expect(edits[0]).toBeLessThan(300);
    expect(Math.min(...edits.slice(2, -1).map((at, i) => at - edits[i + 1]!))).toBeGreaterThanOrEqual(1_190);

    await dm.open("t2", [{ turn: "t2", root: ROOT, person: "U-ann" }]);
    await dm.answer("t2", "and this?", 41, 60);
    expect(slack.shown[1]).toEqual({ token: "token-docs", root: ROOT, words: words(41, 60), open: false });
    expect(slack.of("chat.startStream")[0]!.args).toMatchObject({ channel: "D1", thread_ts: ROOT, recipient_user_id: "U-ann" });
    expect(slack.of("agents.sessions.setStatus").every((c) => c.args.thread_ts === ROOT)).toBe(true);
    expect(slack.of("agents.sessions.setStatus").length).toBeGreaterThan(0);
  });

  it("shows no thread working once the next turn is in another", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("t1", [{ turn: "t1", root: "1.1" }]);
    await dm.answer("t1", "one", 1, 9);
    await dm.open("t2", [{ turn: "t2", root: "2.2" }]);
    await dm.answer("t2", "two", 11, 19);
    expect(slack.shown.map((m) => [m.root, m.words])).toEqual([["1.1", words(1, 9)], ["2.2", words(11, 19)]]);
    expect([status("1.1"), status("2.2")]).toEqual(["active", "active"]);
  });

  it("shows the thread left behind as done when the next turn begins before the last message of the one before is closed", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("t1", [{ turn: "t1", root: "1.1" }]);
    await dm.event("t1", "message.received", { input: "one" });
    slack.takes = 400;
    await dm.event("t1", "message.completed", { blockId: "b1", text: "w1 w2 " });
    await dm.open("t2", [{ turn: "t2", root: "2.2" }]);
    await dm.together([["t1", "turn.completed", {}], ["t2", "message.received", { input: "two" }]]);
    await tick(5_000);
    expect([status("1.1"), status("2.2")]).toEqual(["active", "processing"]);
    await dm.event("t2", "message.completed", { blockId: "b2", text: "w3 " });
    await dm.event("t2", "turn.completed", {});
    await tick(5_000);
    expect([status("1.1"), status("2.2")]).toEqual(["active", "active"]);
    expect(slack.shown.map((m) => [m.root, m.words])).toEqual([["1.1", "w1 w2"], ["2.2", "w3"]]);
  });

  it("keeps the root through an eviction in the middle of a turn", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("t1", [{ turn: "t1", root: ROOT }]);
    await dm.event("t1", "message.received", { input: "hi" });
    await dm.wake();
    await dm.event("t1", "message.completed", { blockId: "b1", text: "w1 w2 " });
    await dm.event("t1", "turn.completed", {});
    await tick(5_000);
    expect(slack.shown.map((m) => [m.root, m.words])).toEqual([[ROOT, "w1 w2"]]);
  });

  it.each([[undefined, "conversations.history"], [ROOT, "conversations.replies"]])("finds a post whose answer was lost where it was sent, and posts it once (root %s)", async (root, read) => {
    const dm = await new Writer("cs_dm", direct).wake();
    const method = root ? "chat.startStream" : "chat.postMessage";
    slack.lose = [method];
    await dm.open("t1", [{ turn: "t1", ...(root ? { root } : {}) }]);
    await dm.answer("t1", "hi", 1, 9);
    await tick(20_000);
    expect(slack.of(read).length).toBeGreaterThan(0);
    expect(slack.shown).toEqual([{ token: "token-docs", root, words: words(1, 9), open: false }]);
  });

  it("puts a card where its own turn was asked, also when the next turn runs elsewhere", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    const spec = { root: "c", elements: { c: { type: "Card", props: { title: "Release" }, children: [] } } };
    await dm.open("t1", [{ turn: "t1", root: "1.1" }]);
    await dm.answer("t1", "a card, when it is there", 1, 5);
    await dm.open("t2", [{ turn: "t2", root: "2.2" }]);
    await dm.event("t2", "message.received", { input: "and here" });
    await dm.event("t1", "card.posted", { card: { id: "cd_1", spec, catalog: "1" } });
    await dm.event("t2", "card.posted", { card: { id: "cd_2", spec, catalog: "1" } });
    await dm.event("t2", "turn.completed", {});
    await tick(5_000);
    expect(slack.of("chat.postMessage").filter((c) => c.args.metadata.event_payload.key.includes("/card.")).map((c) => c.args.thread_ts)).toEqual(["1.1", "2.2"]);
  });
});
