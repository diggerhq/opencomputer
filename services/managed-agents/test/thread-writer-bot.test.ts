import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadOpen, ThreadPost, ThreadState } from "../src/actors/thread-writer/contract.js";
import { SlackPlace } from "../src/actors/thread-writer/slack-thread.js";
import { cursor } from "../src/durable/cursor.js";
import type { Sql } from "../src/durable/sql.js";
import { type Asked as Answers, ThreadFeed } from "../src/actors/computer/thread-feed.js";
import type { CalvinSessionSpec } from "../src/host-protocol/session.js";
import { migrate } from "../src/durable/migrations.js";
import { STEPS as SLACK_STEPS } from "../src/actors/slack/schema.js";
import { writers } from "../src/actors/slack/writers.js";
import { sqlite } from "./fixtures/sqlite.js";
import before from "./fixtures/thread-writer-dbf0a9308.json" with { type: "json" };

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
  /** Methods it refuses. */
  refuse: string[] = [];
  /** How long Slack takes to answer. */
  takes = 0;
  private n = 0;

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = url.pathname.split("/").at(-1)!;
    if (url.host === "files.test") {
      await new Response(init!.body, { duplex: "half" } as ResponseInit).arrayBuffer();
      return new Response("OK");
    }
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
    if (this.refuse.includes(method)) return { ok: false, error: "restricted_action" };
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
      case "files.getUploadURLExternal":
        return { ok: true, upload_url: "https://files.test/up", file_id: `F${++this.n}` };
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

type Asked = Omit<NonNullable<ThreadOpen["asked"]>[number], "dispatched"> & { dispatched?: number };

/** One writer's object, and the session's frames as its Computer tells them. */
class Writer {
  readonly db: Sql;
  seq = 0;
  private dispatched = 0;
  private instance = 0;
  private log: { id: string; seq: number; type: string; turnId: string; data: unknown }[] = [];
  private object!: { open(o: ThreadOpen): Promise<void>; events(i: unknown): Promise<void>; deltas(i: unknown): Promise<void>; committed(i: unknown): Promise<void>; state(): Promise<ThreadState | null>; post(p: ThreadPost): Promise<string>; alarm(): Promise<void> };
  /** What the session's log and its attachments hold: null, the bytes are not stored yet. */
  bytes: Uint8Array | null = new Uint8Array(4);
  constructor(readonly session: string, readonly thread: ThreadOpen["surface"]["thread"], db: Sql = sqlite()) {
    this.db = db;
  }

  async wake(): Promise<this> {
    const { ThreadWriterDurableObject } = await import("../src/actors/thread-writer/durable-object.js");
    // The object before this one is gone: it reads and writes nothing more.
    const mine = ++this.instance;
    if (mine > 1) vi.clearAllTimers(); // with what it waited for, Slack's answers too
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
    const env = { SLACK: { getByName: () => organization }, SESSION_LOG: { idFromName: (n: string) => n, get: () => log, getByName: () => log }, ATTACHMENTS: { get: async () => this.bytes && { body: new Response(this.bytes).body } }, ATTACHMENTS_URL_KEY: "k" };
    this.object = new ThreadWriterDurableObject({ storage, waitUntil: (p: Promise<unknown>) => waited.push(p) } as unknown as DurableObjectState, env as never) as never;
    return this;
  }

  /** The session's Computer: once here, what it tells its writer goes through the production feed. */
  feed: ThreadFeed | undefined;
  /** Each `open` waits for this before it arrives. */
  onItsWay: (o: ThreadOpen) => Promise<void> = async () => undefined;
  opened: ThreadOpen[] = [];
  private get rpc(): Pick<Writer["object"], "events" | "deltas" | "committed"> {
    const { feed } = this;
    if (!feed) return this.object;
    // biome-ignore lint/suspicious/noExplicitAny: a host's frames, as they come
    const pass = (to: (i: any) => void) => async (i: unknown) => (to(i), tick(0) as unknown as Promise<void>);
    return {
      events: pass((i) => feed.events(this.session, i.epoch, i.events)),
      deltas: pass((i) => feed.deltas(this.session, i.epoch, i.deltas)),
      committed: pass((i) => feed.committed(this.session, i.epoch, i.seq)),
    };
  }

  /** From here on told by a Computer's feed, whose claim answers this writer. */
  fed(): this {
    const slots = new Map<string, ThreadOpen>();
    let id: string | null = null;
    let n = 0;
    const row = () => (this.thread.bot ? { surfaces: null, own: undefined, place: { id: "sf_1", thread: this.thread }, writer: id } : undefined);
    this.feed = new ThreadFeed({
      organizationId: () => "org_1",
      machine: () => "m_1",
      writer: () => ({
        open: async (o) => {
          await this.onItsWay(o);
          this.opened.push(o);
          await this.object.open(o);
        },
        events: (i) => this.object.events(i),
        deltas: (i) => this.object.deltas(i),
        committed: (i) => this.object.committed(i),
      }),
      row,
      bound: async () => "w",
      keep: (_s, w) => void (id = w),
      dispatched: () => ++n,
      owe: (_s, _w, o) => void slots.set(o.surface.id, o),
      settled: (_s, surface) => void slots.delete(surface),
      owed: (_s, surface) => slots.get(surface),
      waitUntil: (p) => void waited.push(p),
      now: () => Date.now(),
      watch: () => undefined,
    });
    this.dispatch = (turn, asked) => {
      const { team, channel, ts, bot } = this.thread;
      const spec = { key: this.session, sessionId: this.session, title: "A question", mode: "default", cwd: "/w", owner: { slackUserId: "U-first" }, ...(bot ? { kind: "api" } : { kind: "thread", teamId: team, channel, threadTs: ts }) } as unknown as CalvinSessionSpec;
      const surfaces = bot ? [] : [{ id: "sf_1", kind: "slack", link: { slack: { team, channel, ts: ts! }, client: null }, since: "2026-12-29T00:00:00Z" } as const];
      this.feed!.open(this.session, spec, surfaces, { epoch: 1, lastSeq: this.seq }, id, turn, bot ? { place: { id: "sf_1", thread: this.thread }, ...(asked ? { asked } : {}) } : undefined);
    };
    return this;
  }
  /** A turn goes to the host, and the feed tells of it. */
  dispatch!: (turn: string, asked?: Answers) => void;

  state = () => this.object.state();

  alarm = () => this.object.alarm();
  post = (thread: ThreadPost["thread"], key: string, more: Partial<ThreadPost> = {}) => this.object.post({ org: "org_1", thread, method: "chat.postMessage", args: { text: key }, key, ...more });

  /** `dispatched`: when the Computer dispatched it, by default after every turn opened so far. */
  open(turn: string, asked?: Asked[], dispatched = this.dispatched + 1): Promise<void> {
    this.dispatched = Math.max(this.dispatched, dispatched);
    return this.object.open({
      org: "org_1", machine: "m_1", session: this.session, surface: { id: "sf_1", thread: this.thread }, epoch: 1, dispatched, head: this.seq, seq: this.seq, turnId: turn,
      about: { facts: { key: this.session, mode: "default", cwd: "/w" }, title: "A question", starter: "U-first" }, ...(asked ? { asked: asked.map((a) => ({ dispatched, ...a })) } : {}),
    });
  }

  /** The turns it keeps the place of. */
  kept = () => this.db.exec<{ turn: string }>("SELECT turn FROM asked ORDER BY dispatched").map((r) => r.turn);

  event = (turn: string, type: string, data: unknown) => this.together([[turn, type, data]]);

  async together(events: [turn: string, type: string, data: unknown][]) {
    await this.tell(events);
    await tick(20);
  }

  private async tell(events: [turn: string, type: string, data: unknown][]) {
    const batch = events.map(([turnId, type, data]) => ({ id: `ev_${++this.seq}`, seq: this.seq, type, turnId, data }));
    this.log.push(...batch);
    await this.rpc.events({ session: this.session, epoch: 1, events: batch });
    await this.rpc.committed({ session: this.session, epoch: 1, seq: this.seq });
  }

  /** A turn that says `from`..`to`, a word each 100 ms, and ends. */
  answer = (turn: string, input: string, from: number, to: number) => play(this.steps(turn, input, from, to));

  /** What is said of such a turn, and how long until the next. */
  steps(turn: string, input: string, from: number, to: number): Step[] {
    let text = "";
    const event = (type: string, data: () => unknown, ms = 20): Step => [() => this.tell([[turn, type, data()]]), ms];
    const word = (n: number): Step => [
      async () => {
        await this.rpc.deltas({ session: this.session, epoch: 1, deltas: [{ type: "message.delta", turnId: turn, data: { blockId: `b-${turn}`, text: `w${n} ` }, offset: text.length, afterSeq: this.seq }] });
        text += `w${n} `;
      },
      100,
    ];
    const said = Array.from({ length: to - from + 1 }, (_, i) => word(from + i));
    return [event("message.received", () => ({ input })), ...said, event("message.completed", () => ({ blockId: `b-${turn}`, text })), event("turn.completed", () => ({}), 5_020)];
  }
}

type Step = [say: () => Promise<void>, ms: number];
/** Turns of the same length beside each other, on the one clock. */
async function play(...turns: Step[][]) {
  for (const [i, [, ms]] of turns[0]!.entries()) {
    for (const steps of turns) await steps[i]![0]();
    await tick(ms);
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
  Object.assign(slack, { calls: [], messages: [], lose: [], refuse: [], takes: 0 });
  vi.clearAllMocks();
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

const SPEC = { root: "c", elements: { c: { type: "Card", props: { title: "Release" }, children: [] } } };
const question = (id: string) => ({ ask: { id, question: { questions: [{ id: "q", header: "Which", text: `Which, ${id}?`, options: [{ label: "A" }, { label: "B" }] }] } } });
/** Where each thing that is not a reply was made: a card, an ask or a note by its name, a file by its title. */
const places = () =>
  slack.calls.flatMap(({ method, args }) => {
    if (method === "files.completeUploadExternal") return [[args.files[0].title, args.thread_ts]];
    const key: string = args.metadata?.event_payload?.key ?? "";
    return method === "chat.postMessage" && /\/(card|ask|note)\./.test(key) ? [[key.split("/")[1]!.replace(/^card.*/, "card"), args.thread_ts]] : [];
  });

describe("where a turn's things go", () => {
  /** t1 asked under 1.1 and is over, t2 runs under 2.2. */
  async function second() {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("t1", [{ turn: "t1", root: "1.1" }]);
    await dm.answer("t1", "one", 1, 3);
    await dm.open("t2", [{ turn: "t2", root: "2.2" }]);
    await dm.event("t2", "message.received", { input: "two" });
    return dm;
  }
  const things: [string, string, unknown, string][] = [
    ["a file", "attachment.shared", { attachment: { id: "at_1", name: "a.txt", bytes: 4 }, caption: null, title: null, alt: null }, "a.txt"],
    ["a card", "card.posted", { card: { id: "cd_1", spec: SPEC, catalog: "1" } }, "card"],
    ["an ask", "ask.opened", question("ak_1"), "ask.ak_1"],
  ];

  it.each(things)("%s that the log tells late goes where its own turn was asked, also after an eviction", async (_what, type, data, name) => {
    const dm = await second();
    await dm.wake();
    await dm.event("t1", type, data);
    await tick(5_000);
    expect(places()).toEqual([[name, "1.1"]]);
  });

  it.each(things)("%s still to be sent when the next turn begins, and when the object is evicted, goes where it was asked", async (what, type, data, name) => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("t1", [{ turn: "t1", root: "1.1" }]);
    await dm.event("t1", "message.received", { input: "one" });
    if (what === "a file") dm.bytes = null;
    else slack.takes = 60_000; // the reply before it is under way, and it goes below that
    await dm.event("t1", "message.completed", { blockId: "b1", text: "w1 " });
    await dm.event("t1", type, data);
    await dm.event("t1", "turn.completed", {});
    await dm.open("t2", [{ turn: "t2", root: "2.2" }]);
    await dm.event("t2", "message.received", { input: "two" });
    Object.assign(slack, { calls: [], takes: 0 });
    await dm.wake();
    dm.bytes = new Uint8Array(4);
    await dm.event("t2", "message.completed", { blockId: "b2", text: "w2 " });
    await dm.event("t2", "turn.completed", {});
    await tick(200_000);
    expect(new Set(places().map(String))).toEqual(new Set([`${name},1.1`]));
    expect(slack.shown.find((m) => m.words === "w2")!.root).toBe("2.2");
  });

  it.each<[string, { bytes: number; stored?: false; refused?: string }, string, string]>([
    ["is too large for Slack", { bytes: 1_000_000_001 }, "is too large for Slack.", "too_large"],
    ["never reaches the store", { bytes: 4, stored: false }, "could not be sent to Slack.", "not_stored"],
    ["Slack takes no upload of", { bytes: 4, refused: "files.getUploadURLExternal" }, "could not be sent to Slack.", "restricted_action"],
    ["Slack does not show", { bytes: 4, refused: "files.completeUploadExternal" }, "could not be sent to Slack.", "restricted_action"],
  ])("a file that %s is said not to be there, once, where it was asked for, and the log is told", async (_what, { bytes, stored, refused }, says, code) => {
    const dm = await new Writer("cs_dm", direct).wake();
    if (refused) slack.refuse = [refused];
    if (stored === false) dm.bytes = null;
    await dm.open("t1", [{ turn: "t1", root: "1.1" }]);
    await dm.event("t1", "message.received", { input: "one" });
    await dm.event("t1", "message.completed", { blockId: "b1", text: "w1 " });
    await dm.event("t1", "attachment.shared", { attachment: { id: "at_1", name: "<!channel>.txt", bytes }, caption: null, title: null, alt: null });
    await dm.event("t1", "message.completed", { blockId: "b2", text: "w2 " });
    await dm.event("t1", "turn.completed", {});
    await tick(11 * 60_000);
    await dm.wake();
    await dm.open("t2", [{ turn: "t2", root: "2.2" }]);
    await dm.answer("t2", "two", 3, 3);
    const said = slack.of("chat.postMessage").filter((c) => String(c.args.text).includes("channel"));
    expect(said.map((c) => [c.args.thread_ts, c.args.text])).toEqual([["1.1", `“&lt;!channel&gt;.txt” ${says}`]]);
    expect(lines.filter((l) => l.event === "thread.lost").map((l) => [l.what, l.code])).toEqual([["file", code]]);
    // The answer goes on without it, and below it when it was known in time.
    expect(slack.shown.map((m) => m.words).filter(Boolean)).toEqual(["w1", "w2", "w3"]);
  });

  it("an ask closed long after more turns than are kept is taken away where it stands, and its turn is kept only until then", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("t0", [{ turn: "t0", root: "1.1" }]);
    await dm.event("t0", "message.received", { input: "one" });
    await dm.event("t0", "ask.opened", question("ak_1"));
    await dm.event("t0", "turn.completed", {});
    for (let n = 1; n <= 60; n++) {
      await dm.open(`t${n}`, [{ turn: `t${n}` }]);
      await dm.together([[`t${n}`, "message.received", { input: "more" }], [`t${n}`, "message.completed", { blockId: `b${n}`, text: "w1 " }], [`t${n}`, "turn.completed", {}]]);
      await tick(2_000);
    }
    // The turn that runs, the 50 before it, and the one whose ask is open.
    expect(dm.kept()).toEqual(["t0", ...Array.from({ length: 51 }, (_, i) => `t${i + 10}`)]);
    await dm.wake();
    slack.calls = [];
    await dm.event("t0", "ask.closed", { ask: { ...question("ak_1").ask, status: "answered", answer: { answers: [{ questionId: "q", choices: ["A"] }] }, closedBy: { name: "Ann" } } });
    await tick(5_000);
    const ask = slack.messages.find((m) => /ask\./.test(JSON.stringify(m.metadata ?? "")))!;
    expect(ask.root).toBe("1.1");
    expect(slack.calls.map((c) => [c.method, c.args.ts])).toEqual([["chat.delete", ask.ts]]);
    await dm.open("t61", [{ turn: "t61" }]);
    await dm.answer("t61", "and", 1, 2);
    expect(dm.kept()).not.toContain("t0");
    expect(dm.kept()).toHaveLength(51);
  }, 30_000);

  it("the note that a message waits behind a running step goes where that message was sent, also from an object that woke", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("t1", [{ turn: "t1", root: "1.1" }]);
    await dm.event("t1", "message.received", { input: "one" });
    await dm.event("t1", "tool.started", { callId: "c1", toolName: "Bash", input: { command: "sleep 100" } });
    await dm.open("t2", [{ turn: "t2", root: "2.2" }]);
    await dm.event("t2", "message.received", { input: "two" });
    await dm.wake();
    await dm.open("t3", [{ turn: "t3", root: "3.3" }]);
    await tick(20_000);
    expect(places().map(([name, root]) => [name!.split(".")[0], root])).toEqual([["note", "2.2"]]);
  });

  it("a turn nobody asked for answers where the one before it was asked, also when another is waiting", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("t1", [{ turn: "t1", root: "1.1" }]);
    await dm.answer("t1", "one", 1, 3);
    await dm.wake();
    await dm.event("s1", "message.completed", { blockId: "b", text: "w7 w8 " });
    await dm.event("s1", "turn.completed", {});
    await tick(5_000);
    expect(slack.shown.map((m) => [m.root, m.words])).toEqual([["1.1", "w1 w2 w3"], ["1.1", "w7 w8"]]);
  });

  it("the main app's writer keeps nothing of it", async () => {
    const main = await new Writer("cs_main", channel()).wake();
    for (const t of ["t1", "t2"]) {
      await main.open(t);
      await main.answer(t, "hello", 1, 5);
    }
    expect(main.kept()).toEqual([]);
    expect(main.db.exec("SELECT * FROM missing")).toEqual([]);
    expect(lines.some((l) => l.event === "thread.no_place")).toBe(false);
    const { fold } = (await main.state())! as { fold: { saved: object } };
    expect(Object.keys(fold.saved)).not.toContain("turns");
  });
});

describe("an `open` overtaken on its way", () => {
  const said = (dm: Writer, turn: string, text: string): Promise<void> => dm.together([[turn, "message.received", { input: turn }], [turn, "message.completed", { blockId: `b-${turn}`, text }], [turn, "turn.completed", {}]]);
  const shown = () => slack.shown.map((m) => [m.root, m.words]);

  it("sends a known later turn while a previous DM turn has no place", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("A", [{ turn: "A", root: "1.1" }]);
    await dm.answer("A", "one", 1, 3);
    await said(dm, "B", "w9 ");
    await dm.open("C", [{ turn: "C", root: "3.3" }], 3);
    await dm.event("C", "message.received", { input: "three" });
    const loss = lines.find((l) => l.event === "thread.no_place" && l.public_turn_id === "B");
    expect(loss?.waited_ms).toBeLessThan(100);
    await dm.event("C", "message.completed", { blockId: "b-C", text: "w4 w5 w6 " });
    await dm.event("C", "turn.completed", {});
    await tick(2_000);
    expect(shown()).toEqual([["1.1", "w1 w2 w3"], ["3.3", "w4 w5 w6"]]);
    await dm.wake();
    await dm.open("B", [{ turn: "B", root: "2.2" }], 2);
    expect(lines).toContainEqual(expect.objectContaining({ event: "thread.open_refused", reason: "no_place", public_turn_id: "B" }));
    expect(dm.kept()).not.toContain("B");
    await tick(31_000);
    expect(shown()).toEqual([["1.1", "w1 w2 w3"], ["3.3", "w4 w5 w6"]]);
  });

  it("takes B's late place even after C's open, until C actually runs", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("A", [{ turn: "A", root: "1.1" }]);
    await said(dm, "B", "w2 ");
    await dm.open("C", [{ turn: "C", root: "3.3" }], 3);
    await dm.open("B", [{ turn: "B", root: "2.2" }], 2);
    await said(dm, "C", "w3 ");
    await tick(5_000);
    expect(shown()).toEqual([["2.2", "w2"], ["3.3", "w3"]]);
  });

  it("B's before A's: A's words wait for A's place, and each goes to its own", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("B", [{ turn: "B", root: "2.2" }], 2);
    await said(dm, "A", "w1 ");
    await tick(3_000);
    expect(slack.calls).toEqual([]);
    await dm.open("A", [{ turn: "A", root: "1.1" }], 1);
    await said(dm, "B", "w2 ");
    await tick(5_000);
    expect(shown()).toEqual([["1.1", "w1"], ["2.2", "w2"]]);
    expect([status("1.1"), status("2.2")]).toEqual(["active", "active"]);
  });

  it("A's late, then C: all three are answered where they were asked, and A's is not taken for the latest", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("B", [{ turn: "B", root: "2.2" }], 2);
    await dm.open("A", [{ turn: "A", root: "1.1" }], 1);
    await dm.open("C", [{ turn: "C" }], 3);
    expect(dm.kept()).toEqual(["A", "B", "C"]);
    for (const [turn, text] of [["A", "w1 "], ["B", "w2 "], ["C", "w3 "]] as const) await said(dm, turn, text);
    await tick(8_000);
    expect(shown().sort()).toEqual([["1.1", "w1"], ["2.2", "w2"], [undefined, "w3"]].sort());
    expect([status("1.1"), status("2.2")]).toEqual(["active", "active"]);
  });

  it("B's events before B's open, on a feed that ran A: nothing of B is shown under A", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("A", [{ turn: "A", root: "1.1" }]);
    await dm.answer("A", "one", 1, 3);
    await dm.together([["B", "message.received", { input: "two" }], ["B", "message.completed", { blockId: "b", text: "w9 " }]]);
    await tick(2_000);
    expect(shown()).toEqual([["1.1", "w1 w2 w3"]]);
    await dm.open("B", [{ turn: "B", root: "2.2" }]);
    await dm.event("B", "turn.completed", {});
    await tick(5_000);
    expect(shown()).toEqual([["1.1", "w1 w2 w3"], ["2.2", "w9"]]);
    expect([status("1.1"), status("2.2")]).toEqual(["active", "active"]);
  });

  it("one that never comes: after 30 s its words are lost, said, and shown nowhere else; the next turn is answered", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("A", [{ turn: "A", root: "1.1" }]);
    await dm.answer("A", "one", 1, 3);
    await said(dm, "B", "w9 ");
    await tick(40_000);
    expect(lines).toContainEqual(expect.objectContaining({ event: "thread.no_place", public_turn_id: "B", waited_ms: 30_000 }));
    await expect(dm.open("B", [{ turn: "B", root: "2.2" }])).resolves.toBeUndefined();
    expect(dm.kept()).not.toContain("B");
    expect(shown()).toEqual([["1.1", "w1 w2 w3"]]);
    expect(lines).toContainEqual(expect.objectContaining({ event: "thread.no_place", public_turn_id: "B" }));
    await dm.open("C", [{ turn: "C", root: "3.3" }]);
    await dm.answer("C", "three", 4, 6);
    expect(shown().at(-1)).toEqual(["3.3", "w4 w5 w6"]);
  });

  it("acknowledges a coalesced open, refusing only the expired turn", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("A", [{ turn: "A", root: "1.1" }]);
    await said(dm, "B", "w2 ");
    await tick(30_001);
    const asked = [{ turn: "B", root: "2.2", dispatched: 2 }, { turn: "C", root: "3.3", dispatched: 3 }];
    await expect(dm.open("C", asked, 3)).resolves.toBeUndefined();
    expect(lines.filter((l) => l.event === "thread.open_refused")).toEqual([
      expect.objectContaining({ reason: "no_place", public_turn_id: "B" }),
    ]);
    expect(dm.kept()).toEqual(["A", "C"]);
    await said(dm, "C", "w3 ");
    await tick(5_000);
    expect(shown()).toEqual([["3.3", "w3"]]);
  });

  it("expires by alarm after eviction and refuses the late open", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("A", [{ turn: "A" }]);
    await said(dm, "B", "w2 ");
    await dm.wake();
    await tick(30_001);
    await dm.alarm();
    await expect(dm.open("B", [{ turn: "B", root: "2.2" }])).resolves.toBeUndefined();
    expect(dm.kept()).not.toContain("B");
    expect(lines.filter((l) => l.event === "thread.no_place" && l.public_turn_id === "B")).toHaveLength(1);
  });

  it.each(["events", "bytes"])("ends the wait at its limit on %s", async (limit) => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("A", [{ turn: "A" }]);
    await dm.event("B", "message.received", { input: "two" });
    const body = limit === "bytes" ? "a".repeat(256 * 1024) : "a";
    await dm.together(Array.from({ length: limit === "bytes" ? 1 : 129 }, () => ["B", "other", { body }]));
    expect(lines).toContainEqual(expect.objectContaining({ event: "thread.no_place", public_turn_id: "B" }));
    expect(slack.calls).toEqual([]);
  });

  it("each wait ends after 30 s, however many turns are waited for at once", async () => {
    const dm = await new Writer("cs_dm", direct).wake();
    await dm.open("A", [{ turn: "A", root: "1.1" }]);
    const { fed } = (dm as unknown as { object: { fed: { place(whose: { turn: string }): Promise<unknown> } } }).object;
    const ended: unknown[] = [];
    for (let n = 0; n < 120; n++) void fed.place({ turn: `lost-${n}` }).then((at) => ended.push(at));
    await tick(29_000);
    expect(ended).toEqual([]);
    await tick(1_500);
    expect(ended).toEqual(Array(120).fill(undefined));
    expect(dm.db.exec("SELECT turn FROM missing ORDER BY rowid")).toEqual(Array.from({ length: 50 }, (_, i) => ({ turn: `lost-${i + 70}` })));
    await dm.wake();
    const recent = Array.from({ length: 50 }, (_, i) => ({ turn: `known-${i}`, dispatched: 200 + i }));
    await dm.open("known-49", recent, 249);
    // An old RPC still in flight, even for a failure whose row was trimmed.
    await dm.open("lost-0", [{ turn: "lost-0", root: "2.2" }], 2);
    expect(dm.kept()).not.toContain("lost-0");
    expect(lines).toContainEqual(expect.objectContaining({ event: "thread.open_refused", public_turn_id: "lost-0" }));
  });
});

describe("a post handed to a writer", () => {
  const refusals = () => lines.filter((l) => l.event === "thread.post_refused").map((l) => l.code);

  it.each<[string, boolean, { bot?: string }]>([["the main app", false, {}], ["the main app", true, {}], ["another bot", false, { bot: "th_ops" }], ["another bot", true, { bot: "th_ops" }]])("naming %s is refused by a bot's writer (woken: %s), which writes on as its own", async (_who, cold, who) => {
    const docs = await new Writer("cs_docs", channel("th_docs")).wake();
    await docs.open("t1", [{ turn: "t1" }]);
    if (cold) await docs.wake();
    expect(await docs.post({ team: "T1", channel: "C1", ts: ROOT, ...who }, "k1")).toBe("refused");
    expect(refusals()).toEqual(["wrong_place"]);
    expect(docs.db.exec("SELECT * FROM _owed")).toEqual([]);
    expect(await docs.post(channel("th_docs"), "k2")).toBe("taken");
    await docs.answer("t1", "hi", 1, 3);
    expect(new Set(slack.calls.map((c) => c.token))).toEqual(new Set(["token-docs"]));
    expect(slack.of("chat.postMessage").map((c) => c.args.text)).toEqual(["k2"]);
  });

  it.each([{ team: "T2" }, { channel: "C2" }, { ts: "9.9" }, { ts: null }])("for another place (%o), organization or channel is refused", async (other) => {
    const docs = await new Writer("cs_docs", channel("th_docs")).wake();
    await docs.open("t1", [{ turn: "t1" }]);
    expect(await docs.post({ ...channel("th_docs"), ...other }, "k1")).toBe("refused");
    expect(await docs.post(channel("th_docs"), "k1", { org: "org_2" })).toBe("refused");
    expect(await docs.post(channel("th_docs"), "k1", { args: { channel: "C2", text: "k1" } })).toBe("refused");
    expect(await docs.post(channel("th_docs"), "k1", { args: { thread_ts: "9.9", text: "k1" } })).toBe("refused");
    expect(slack.calls).toEqual([]);
  });

  it("is compared again when it is sent: one kept for another place before is dropped by the object that wakes", async () => {
    const docs = await new Writer("cs_docs", channel("th_docs")).wake();
    await docs.open("t1", [{ turn: "t1" }]);
    for (const [n, bot] of [undefined, "th_ops"].entries()) {
      docs.db.exec("INSERT INTO _owed (grp, key, call, body, at) VALUES (?, ?, 'post', ?, 0)", `g${n}`, `g${n}`, JSON.stringify({ org: "org_1", thread: channel(bot), method: "chat.postMessage", args: { text: "x" }, key: `g${n}` }));
    }
    docs.db.exec("UPDATE _alarm SET at = 0");
    docs.db.exec("INSERT INTO _alarm (purpose, at) VALUES ('owed', 0) ON CONFLICT DO UPDATE SET at = 0");
    await docs.wake();
    await docs.alarm();
    await tick(1_000);
    expect(docs.db.exec("SELECT * FROM _owed")).toEqual([]);
    expect(refusals()).toEqual(["wrong_place", "wrong_place"]);
    expect(slack.calls).toEqual([]);
    await docs.answer("t1", "hi", 1, 3);
    expect(new Set(slack.calls.map((c) => c.token))).toEqual(new Set(["token-docs"]));
  });

  it("tells its bot, asked again, that the post is in Slack; one that ended with no answer of Slack's is looked for and posted once", async () => {
    const docs = await new Writer("cs_docs", channel("th_docs")).wake();
    await docs.open("t1", [{ turn: "t1" }]);
    const say = () => docs.post(channel("th_docs"), "k1", { args: { channel: "C1", thread_ts: ROOT, text: "k1" } });
    const posted = () => slack.of("chat.postMessage").map((c) => c.args.text);
    expect(await say()).toBe("taken");
    await tick(1_000);
    expect(await say()).toBe("said");
    // As its tries leave it when the last answer is lost: sent, with no id, and owed no more.
    docs.db.exec("UPDATE _created SET id = NULL WHERE key = 'post:k1'");
    expect(await say()).toBe("taken");
    await tick(1_000);
    expect(await say()).toBe("said");
    expect(posted()).toEqual(["k1"]);
  });

  it("by the main app for a thread its runner writes is answered as before, and a bot's is not taken there", async () => {
    const main = await new Writer("cs_main", channel()).wake();
    await main.open("t1");
    expect(await main.post(channel(), "k")).toBe("not_holder");
    expect(await main.post(channel("th_docs"), "k")).toBe("refused");
    await main.wake();
    expect(await main.post(channel(), "k")).toBe("not_holder");
    expect(slack.calls).toEqual([]);
  });
});

describe("the bot's app taken out of Slack", () => {
  const app = (token: string | null) => organization.botAppToken.mockImplementation(async () => (token ? { token, user: "U-new" } : null));
  afterEach(() => void organization.botAppToken.mockImplementation(async (bot, team) => (team === "T1" && TOKENS[bot] ? { token: TOKENS[bot], user: `U-${TOKENS[bot]}` } : null)));

  it("ends what a warm writer sends at lease expiry, though Slack still takes the old token; another app's is used when it comes", async () => {
    const docs = await new Writer("cs_docs", channel("th_docs")).wake();
    await docs.open("t1", [{ turn: "t1" }]);
    await docs.answer("t1", "hi", 1, 3);
    app(null);
    await tick(5_000);
    const before = slack.calls.length;
    await docs.open("t2", [{ turn: "t2" }]);
    await docs.answer("t2", "hi", 4, 6);
    await docs.post(channel("th_docs"), "late");
    await tick(5_000);
    expect(slack.calls).toHaveLength(before);
    app("token-new");
    await docs.open("t3", [{ turn: "t3" }]);
    await docs.answer("t3", "hi", 7, 9);
    expect(new Set(slack.calls.slice(before).map((c) => c.token))).toEqual(new Set(["token-new"]));
  });

  it("is learned at the next open too, and that open does not wait for the answer", async () => {
    const docs = await new Writer("cs_docs", channel("th_docs")).wake();
    await docs.open("t1", [{ turn: "t1" }]);
    await docs.answer("t1", "hi", 1, 3);
    const answer = Promise.withResolvers<null>();
    organization.botAppToken.mockImplementation(() => answer.promise);
    await docs.open("t2", [{ turn: "t2" }]); // resolves with the question still out
    answer.resolve(null);
    await tick(0);
    const before = slack.calls.length;
    await docs.answer("t2", "hi", 4, 6);
    expect(slack.calls).toHaveLength(before);
  });

  const place = () => new SlackPlace({ thread: channel("th_docs"), taken: () => false, bot: () => organization.botAppToken("th_docs", "T1") });
  const post = { method: "chat.postMessage", args: { channel: "C1", text: "hello" } };

  it("refreshes halfway through on a send without waiting, and expires from lookup start", async () => {
    const writer = place();
    await writer.ready();
    const next = Promise.withResolvers<{ token: string; user: string }>();
    organization.botAppToken.mockImplementationOnce(() => next.promise);
    await tick(2_500);
    expect(await writer.call(post)).toMatchObject({ did: "done" });
    expect(slack.calls.at(-1)?.token).toBe("token-docs");
    await tick(2_000);
    next.resolve({ token: "new", user: "U" });
    await tick(0);
    expect(await writer.call(post)).toMatchObject({ did: "done" });
    expect(slack.calls.at(-1)?.token).toBe("new");
    app(null);
    await tick(3_000);
    expect(await writer.call(post)).toEqual({ did: "refused", code: "not_connected" });
    expect(slack.calls).toHaveLength(2);
  });

  it("never installs a late answer and retries a failed lookup", async () => {
    const writer = place();
    const old = Promise.withResolvers<{ token: string; user: string }>();
    organization.botAppToken.mockImplementationOnce(() => old.promise);
    const pending = writer.call(post);
    await tick(5_001);
    expect(await pending).toMatchObject({ did: "limited" });
    app("new");
    old.resolve({ token: "old", user: "U" });
    await tick(0);
    expect(await writer.call(post)).toMatchObject({ did: "done" });
    expect(slack.calls.map((c) => c.token)).toEqual(["new"]);
  });

  it("retries a failed lookup for an owed post and durably refuses a detached app", async () => {
    const docs = await new Writer("cs_docs", channel("th_docs")).wake();
    await docs.open("t1", [{ turn: "t1" }]);
    await tick(5_001);
    organization.botAppToken.mockRejectedValueOnce(new Error("unavailable"));
    await docs.post(channel("th_docs"), "retry");
    await tick(100);
    expect(slack.calls).toHaveLength(0);
    expect(lines.some((l) => l.event === "thread.bot_lookup_failed")).toBe(true);
    await tick(2_000);
    expect(slack.of("chat.postMessage").map((c) => c.args.text)).toEqual(["retry"]);
    await tick(5_001);
    app(null);
    await docs.post(channel("th_docs"), "refuse");
    await tick(100);
    expect(lines.some((l) => l.event === "thread.post_refused" && l.code === "not_connected")).toBe(true);
    expect(docs.db.exec("SELECT * FROM _owed WHERE call = 'post'")).toEqual([]);
    app("new");
    await docs.wake();
    await tick(5_000);
    expect(slack.of("chat.postMessage").map((c) => c.args.text)).toEqual(["retry"]);
  });

  it("ends a file that waits for its bytes", async () => {
    const docs = await new Writer("cs_docs", channel("th_docs")).wake();
    await docs.open("t1", [{ turn: "t1" }]);
    await docs.event("t1", "message.received", { input: "hi" });
    docs.bytes = null;
    await docs.event("t1", "attachment.shared", { attachment: { id: "at_1", name: "a.txt", bytes: 4 }, caption: null, title: null, alt: null });
    await tick(500);
    app(null);
    await tick(5_000);
    docs.bytes = new Uint8Array(4);
    await tick(10_000);
    expect(slack.calls.filter((c) => c.method.startsWith("files."))).toEqual([]);
  });
});

/**
 * What the writer as it was at dbf0a9308 (before a place named its app) left in its database, in the middle of the main
 * app's turn t1: a stream open, a step running, a lost reply owed to the log and, where the platform writes, a post owed.
 */
describe("a writer from before bots had one", () => {
  const load = (as: keyof typeof before): Sql => {
    const db = sqlite();
    for (const statement of before[as]) db.exec(statement);
    return db;
  };
  const rows = (db: Sql) => Object.fromEntries(["thread", "_created", "_owed", "_alarm", "lost_gone", "retired"].map((t) => [t, db.exec<Args>(`SELECT * FROM ${t}`)]));

  it.each(["runner", "platform"] as const)("written by the %s comes through as it was, and its turn goes on", async (holder) => {
    const db = load(holder);
    const was = rows(db);
    expect(was).toMatchObject({ thread: [{ holder, cursor: 3, dispatched: 1, fold: expect.stringContaining("run-1") }], _owed: [{ call: "lost" }, ...(holder === "platform" ? [{ call: "post" }] : [])] });
    if (holder === "platform") slack.messages.push({ ts: was._created!.find((c) => c.key === "cs_old/t1.1")!.id, token: "token-main", root: ROOT, text: "w1 w2 ", open: true, user: "U-token-main" });
    vi.setSystemTime(START + 5_000);
    const main = await new Writer("cs_old", channel(), db).wake();
    expect(await main.state()).toMatchObject({ holder, thread: channel(), fold: JSON.parse(was.thread![0]!.fold) });
    expect(rows(db)).toEqual({ ...was, thread: [{ ...was.thread![0], bot: null }] });
    expect(db.exec("SELECT applied FROM _migrations")).toEqual([{ applied: 8 }]);

    main.seq = 3;
    const owed = main.alarm(); // sent beside the turn
    await main.event("t1", "tool.completed", { callId: "c1", output: "" });
    await main.event("t1", "message.completed", { blockId: "b2", text: "w3 " });
    await main.event("t1", "turn.completed", {});
    await tick(200_000);
    await owed;
    expect(main.kept()).toEqual([]);
    expect(organization.botAppToken).not.toHaveBeenCalled();
    if (holder === "runner") {
      expect(slack.calls).toEqual([]);
      expect(lines.filter((l) => l.event === "shadow.call").map((l) => l.method)).toEqual(expect.arrayContaining(["chat.stopStream", "chat.update"]));
    } else {
      expect(new Set(slack.calls.map((c) => c.token))).toEqual(new Set(["token-main"]));
      expect(slack.messages[0]).toMatchObject({ text: expect.stringMatching(/w1 w2.*w3/), open: false });
      expect(slack.of("chat.postMessage").map((c) => c.args.text)).toEqual(["kept"]);
    }
  });

  it("of a deleted session stays retired", async () => {
    const db = load("retired");
    const main = await new Writer("cs_old", channel(), db).wake();
    await main.open("t2");
    await main.answer("t2", "hi", 1, 3);
    expect(await main.state()).toBeNull();
    expect(await main.post(channel(), "k")).toBe("gone");
    expect(rows(db)).toMatchObject({ thread: [], retired: [{ k: 1 }], _owed: [], _alarm: [] });
    expect(slack.calls).toEqual([]);
  });

  it("is still the one its session claims, in the organization's Slack", () => {
    const db = sqlite();
    migrate(db, SLACK_STEPS);
    db.exec("INSERT INTO writer (session_id, id) VALUES ('cs_old', 'w_1')");
    db.exec("INSERT INTO writer (session_id, gone) VALUES ('cs_gone', 1)");
    migrate(db, SLACK_STEPS);
    expect([writers.idOf(db, "cs_old"), writers.idOf(db, "cs_gone")]).toEqual(["w_1", undefined]);
    expect(db.exec("SELECT id FROM writer WHERE session_id = 'cs_old'")).toEqual([{ id: "w_1" }]);
  });
});

describe("a published bot's conversation, from its Computer's feed to Slack", () => {
  const HELLO = "[Slack: from Ann (<@U1>) in #eng, mentions you]\nhello";
  /** Each call the main app's shadow makes: which, when, and the text it carries. */
  const shadow = () => lines.filter((l) => l.event === "shadow.call" && l.session_key === "cs_main");

  it("is written with the bot's token from its first word, while the main app's thread beside it is told and shadowed as it is alone", async () => {
    const alone = (await new Writer("cs_main", channel()).wake()).fed();
    alone.dispatch("t1");
    await alone.answer("t1", HELLO, 101, 130);
    const [was, told] = [shadow(), alone.opened];
    expect(was.length).toBeGreaterThan(3);
    expect(slack.calls).toEqual([]);

    lines = [];
    vi.setSystemTime(START);
    const main = (await new Writer("cs_main", channel()).wake()).fed();
    const bot = (await new Writer("cs_docs", channel("th_docs")).wake()).fed();
    main.dispatch("t1");
    bot.dispatch("t1", { person: "U-ann" });
    await play(main.steps("t1", HELLO, 101, 130), bot.steps("t1", "hello", 1, 30));
    expect(slack.shown).toEqual([{ token: "token-docs", root: ROOT, words: words(1, 30), open: false }]);
    expect(new Set(slack.calls.map((c) => c.token))).toEqual(new Set(["token-docs"]));
    expect(slack.of("chat.startStream")[0]!.args).toMatchObject({ channel: "C1", thread_ts: ROOT, recipient_user_id: "U-ann" });
    expect(shadow()).toEqual(was);
    expect(main.opened).toEqual(told);
    expect(main.opened[0]).not.toHaveProperty("asked");
    expect([(await main.state())!.holder, main.kept()]).toEqual(["runner", []]);
    expect(JSON.stringify([lines, main.opened, bot.opened])).not.toContain("token-");
  });

  it("in a direct message one writer answers at the top level, then under a root, then at the top level", async () => {
    const dm = (await new Writer("cs_dm", direct).wake()).fed();
    const turns: [string, string | undefined, number][] = [["t1", undefined, 1], ["t2", ROOT, 21], ["t3", undefined, 41]];
    for (const [turn, root, from] of turns) {
      dm.dispatch(turn, { person: "U-ann", ...(root ? { root } : {}) });
      await dm.answer(turn, "hello", from, from + 19);
    }
    expect(slack.shown).toEqual(turns.map(([, root, from]) => ({ token: "token-docs", root, words: words(from, from + 19), open: false })));
  });

  // What a call that arrives out of its order may not do: address the wrong thread of a direct message.
  it("a turn's words that come before its `open` wait for it, with an earlier turn's root still the last one known", async () => {
    const dm = (await new Writer("cs_dm", direct).wake()).fed();
    dm.dispatch("t1", { root: "10.000001" });
    await dm.answer("t1", "hello", 1, 5);
    let arrive!: () => void;
    dm.onItsWay = (o) => (o.turnId === "t2" ? new Promise((r) => (arrive = r)) : Promise.resolve());
    dm.dispatch("t2", { root: "20.000002" });
    await dm.event("t2", "message.received", { input: "again" });
    await dm.event("t2", "message.completed", { blockId: "b-t2", text: "w6 w7" });
    expect(slack.shown.map((m) => m.root)).toEqual(["10.000001"]);
    arrive();
    await dm.event("t2", "turn.completed", {});
    await tick(5_000);
    expect(slack.shown.map((m) => [m.root, m.words, m.open])).toEqual([["10.000001", words(1, 5), false], ["20.000002", "w6 w7", false]]);
  });

  it("a later turn's `open` that arrives first places the one before it; that one's own, late, moves nothing for the turn after", async () => {
    const dm = (await new Writer("cs_dm", direct).wake()).fed();
    dm.dispatch("t0");
    await dm.answer("t0", "hello", 1, 2);
    let late!: () => void;
    dm.onItsWay = (o) => (o.turnId === "t1" ? new Promise((r) => (late = r)) : Promise.resolve());
    dm.dispatch("t1", { root: "10.000001" });
    dm.dispatch("t2", { root: "20.000002" });
    await tick(0);
    expect(dm.opened.at(-1)!.asked!.map((a) => a.turn)).toEqual(["t1", "t2"]);
    await dm.answer("t1", "one", 11, 15);
    await dm.answer("t2", "two", 21, 25);
    late();
    dm.dispatch("t3", { root: "30.000003" });
    await dm.answer("t3", "three", 31, 35);
    expect(slack.shown.map((m) => [m.root, m.words])).toEqual([[undefined, words(1, 2)], ["10.000001", words(11, 15)], ["20.000002", words(21, 25)], ["30.000003", words(31, 35)]]);
    for (const root of ["10.000001", "20.000002", "30.000003"]) expect(status(root)).not.toBe("in_progress");
  });

  it("a turn whose `open` failed until its wait had ended is refused in the next turn's `open`, which places that turn and is owed no more", async () => {
    const dm = (await new Writer("cs_dm", direct).wake()).fed();
    dm.dispatch("t1", { root: "10.000001" });
    await dm.answer("t1", "one", 1, 5);
    dm.onItsWay = () => Promise.reject(new Error("not reached"));
    dm.dispatch("t2", { root: "20.000002" });
    await dm.answer("t2", "two", 11, 15);
    await tick(31_000);
    expect(lines.filter((l) => l.event === "thread.no_place" && l.public_turn_id === "t2")).toHaveLength(1);
    dm.onItsWay = async () => undefined;
    dm.dispatch("t3", { root: "30.000003" });
    await dm.answer("t3", "three", 21, 25);
    dm.dispatch("t4");
    await dm.answer("t4", "four", 31, 35);
    expect(dm.opened.map((o) => o.asked!.map((a) => a.turn))).toEqual([["t1"], ["t2", "t3"], ["t4"]]);
    expect(lines.filter((l) => l.event === "thread.open_refused").map((l) => l.public_turn_id)).toEqual(["t2"]);
    expect(slack.shown.map((m) => [m.root, m.words, m.open])).toEqual([["10.000001", words(1, 5), false], ["30.000003", words(21, 25), false], [undefined, words(31, 35), false]]);
  });
});
