import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Heard } from "../../../computer/contracts/slack/thread-fold.js";
import type { ThreadPost } from "../src/actors/thread-writer/contract.js";
import { fresh, sender, Show, type Saved, type ShowInput } from "../src/actors/thread-writer/show.js";
import { goneTable, LOST, LOST_FOR_MS, lostDue, lostGroup, oweLost, reportLost, sendLost, type LostRecord } from "../src/actors/thread-writer/lost.js";
import { owePost, sendPost } from "../src/actors/thread-writer/posts.js";
import { named, SlackPlace } from "../src/actors/thread-writer/slack-thread.js";
import { SlackApiError, type slackRequest } from "../src/channels/slack-api.js";
import { Dispatch, dispatchTable } from "../src/durable/dispatch.js";
import { STEPS } from "../src/actors/thread-writer/store.js";
import { alarms as clock } from "../src/durable/alarms.js";
import { migrate } from "../src/durable/migrations.js";
import { owed } from "../src/durable/outbox.js";
import type { Sql } from "../src/durable/sql.js";
import { sqlite } from "./fixtures/sqlite.js";

/**
 * The thread writer from the fold to Slack (work 211, S6), over a Slack that keeps what lands. Whatever happens to a
 * call, or to the object, the thread ends holding what the log holds, once. The log's text is numbered words, so
 * a word lost, doubled or out of place shows.
 */

/**
 * `refuse`: Slack does not take it; `lost`: it lands and the answer is lost at once; `slow`: the same, known only when the request times out; `behind`:
 * the answer is lost and it lands 3 s after; `dropped`: it never lands; `evict`, `newer`: the object goes, or another
 * generation takes the thread, while the call is out.
 */
type Fault = "refuse" | "limit" | "lost" | "slow" | "behind" | "dropped" | "evict" | "newer";
type Args = Record<string, any>; // biome-ignore lint/suspicious/noExplicitAny: Slack's arguments, as they come
interface Message {
  ts: string;
  user: string;
  text: string;
  blocks: unknown[];
  metadata?: unknown;
  files?: { id: string; title: string }[];
  open: boolean;
}

const START = Date.parse("2026-12-28T12:00:00Z");
const thread = { team: "T1", channel: "C1", ts: `${START / 1_000 - 60}.000100` };

class FakeSlack {
  messages: Message[] = [];
  uploads: string[] = [];
  bar = "";
  calls: string[] = [];
  faults: Record<string, (Fault | undefined)[]> = {};
  /** What a fault other than an answer does. */
  on: Record<"evict" | "newer", () => void> = { evict: () => {}, newer: () => {} };
  private n = 0;

  /** The API as one instance of the object reaches it: once it is gone nothing it sends arrives and it hears nothing. */
  reach(alive: () => boolean): { request: typeof slackRequest; fetch: typeof fetch } {
    const never = new Promise<never>(() => {});
    const call = async (method: string, land: () => Record<string, unknown>) => {
      if (!alive()) return never;
      this.calls.push(method);
      const fault = this.faults[method]?.shift();
      if (fault === "refuse") throw new SlackApiError(method, "rejected", "restricted_action");
      if (fault === "limit") throw new SlackApiError(method, "rejected", "ratelimited", { retryAfterMs: 7_000 });
      if (fault === "dropped") throw new SlackApiError(method, "uncertain", "transport");
      if (fault === "behind") {
        setTimeout(() => {
          try {
            land();
          } catch {} // Slack refuses it by then
        }, 3_000);
        throw new SlackApiError(method, "uncertain", "transport");
      }
      const answer = land();
      if (fault === "evict" || fault === "newer") this.on[fault]();
      await new Promise((resolve) => setTimeout(resolve, fault === "slow" ? 10_000 : 40));
      if (!alive()) return never;
      if (fault === "lost" || fault === "slow") throw new SlackApiError(method, "uncertain", "request_timeout");
      return answer;
    };
    return {
      request: (_token, method, args) => call(method, () => this.land(method, args)),
      fetch: async (url, init) => {
        const bytes = await new Response(init?.body).text();
        await call("upload", () => (this.uploads.push(`${String(url)}:${bytes}`), {}));
        return new Response("OK");
      },
    };
  }

  private land(method: string, args: Args): Record<string, unknown> {
    const no = (code: string) => new SlackApiError(method, "rejected", code);
    const make = (m: Partial<Message>) => {
      const made = { ts: `${Math.floor(Date.now() / 1_000)}.${String(++this.n).padStart(6, "0")}`, user: "UBOT", text: "", blocks: [], open: false, ...m };
      this.messages.push(made);
      return { ts: made.ts };
    };
    const said = (chunks: Args[] = []) => chunks.flatMap((c) => (c.type === "markdown_text" ? [c.text] : [])).join("");
    const at = this.messages.find((m) => m.ts === args.ts);
    switch (method) {
      case "chat.startStream":
        return make({ text: said(args.chunks), blocks: args.chunks.filter((c: Args) => c.type !== "markdown_text"), open: true });
      case "chat.appendStream":
      case "chat.stopStream":
        if (!at?.open) throw no("message_not_in_streaming_state");
        at.text += said(args.chunks);
        if (method === "chat.stopStream") at.open = false;
        return {};
      case "chat.postMessage":
        return make({ text: args.blocks ? "" : args.text, blocks: args.blocks ?? [], metadata: args.metadata });
      case "chat.update":
        if (!at) throw no("message_not_found");
        if (at.open) throw no("streaming_state_conflict");
        at.text = "";
        at.blocks = args.blocks;
        return {};
      case "chat.delete":
        if (!at) throw no("message_not_found");
        this.messages = this.messages.filter((m) => m !== at);
        return {};
      case "conversations.replies":
        return { messages: this.messages.filter((m) => Number(m.ts) >= Number(args.oldest)), has_more: false };
      case "files.getUploadURLExternal":
        return { upload_url: `https://files.test/${++this.n}`, file_id: `F${this.n}` };
      case "files.completeUploadExternal":
        return make({ files: args.files });
      case "agents.conversations.setProperties":
        this.bar = JSON.stringify(args);
        return {};
      default:
        return {};
    }
  }

  /** What a person reads, message by message: the words, and the files' titles. */
  get shown(): string[] {
    return this.messages.map((m) => `${m.text} ${JSON.stringify(m.blocks).replaceAll("\\n", " ")} ${(m.files ?? []).map((f) => f.title).join(" ")}`.match(/\b(w\d+|[\w-]+\.png|notice|gone|Still)\b/g)?.join(" ") ?? "");
  }
}

type Entry = { log: ShowInput } | { delta: ShowInput };
let words = 0;
const record = (r: Heard): ShowInput => ({ type: "record", turn: "trn_1", record: r });
/** One answer of the model: its deltas, then the event that holds it whole. */
function says(count: number): Entry[] {
  const deltas = Array.from({ length: count }, () => `w${++words} `);
  return [
    { log: record({ t: "request", phase: "first_token" }) },
    ...deltas.map((delta): Entry => ({ delta: record({ t: "live", kind: "text", id: "b", delta }) })),
    { log: record({ t: "text", delta: deltas.join("") }) },
  ];
}
const file = (name: string): Entry => ({ log: record({ t: "file", shared: { attachment: { id: `at_${name}`, name, bytes: 5 }, caption: null, title: null, alt: null } }) });
const asked: Entry = { log: { type: "message", turn: "trn_1", person: "U1", addressed: true } };
const ended: Entry = { log: record({ t: "turn_ended", reason: "done" }) };

/** The object and what it leaves in storage: evicted, the next one goes on from what was kept. */
class Thread {
  slack = new FakeSlack();
  sql = sqlite();
  found: string[] = [];
  evictions = 0;
  stored = true;
  /** What the session's host was asked to record, each time it was asked, and how many times it takes nothing first. */
  readonly recorded: LostRecord[] = [];
  deaf = 0;
  /** When the writer asked for a file's bytes. */
  readonly asks: number[] = [];
  /** Writes to storage and calls to Slack, as they were made. */
  order: string[] = [];
  private generation = 1;
  private kept: { saved: string; cursor: number };
  private instance = 0;
  place!: SlackPlace;
  private shows: Show[] = [];
  private show!: Show;
  dispatch!: Dispatch;
  private mine!: Sql;
  /** The one before went inside a block: its text comes whole with the event. */
  private missed = false;
  /** The next instance leaves an open message as it is until the fold has what it shows. */
  private held = false;

  constructor(session: object = {}) {
    this.kept = { saved: JSON.stringify(fresh({ session: { cwd: "/w", mode: "default", ...session } })), cursor: 0 };
    migrate(this.sql, [dispatchTable, goneTable]);
    this.slack.on = {
      evict: () => {
        this.evictions += 1;
        this.begin();
        this.hold();
      },
      newer: () => {
        this.generation += 1;
        this.hold();
      },
    };
    this.begin();
    this.hold();
  }

  /** An instance of the object. The one before it ends where it was: it sends, hears and writes nothing more. */
  private begin() {
    const mine = ++this.instance;
    const alive = () => this.instance === mine;
    for (const show of this.shows.splice(0)) show.end();
    const sql: Sql = {
      exec: <T>(query: string, ...args: unknown[]): T[] => {
        if (!alive()) return [];
        if (!query.startsWith("SELECT")) this.order.push("write");
        return this.sql.exec<T>(query, ...args);
      },
      transaction: (fn) => this.sql.transaction(fn),
      arm: () => {},
    };
    const { request, fetch } = this.slack.reach(alive);
    const slack: SlackPlace = new SlackPlace({ thread, bot: async () => ({ token: "t", user: "UBOT" }), taken: (id) => dispatch.made(id), request: (...a) => (this.order.push(a[1]), request(...a)), fetch });
    const dispatch: Dispatch = new Dispatch(sql, {
      call: (call, current) => slack.call(call, current),
      find: (key, call, since) => slack.find(key, call, since),
      holds: (g) => g === undefined || g === this.generation,
      recovered: (what) => void this.found.push(what),
      sleep: (ms) => new Promise((resolve) => setTimeout(() => alive() && resolve(), ms)),
    });
    dispatch.ahead();
    this.dispatch = dispatch;
    this.place = slack;
    this.mine = sql;
    if (owed.groups(sql).length) this.tell();
  }

  /** A holder of the thread: it takes up what was kept. */
  private hold() {
    const send = sender({
      dispatch: this.dispatch,
      slack: this.place,
      thread,
      session: () => ({ id: "ses_a", title: "Work", starter: "U1" }),
      generation: this.generation,
      stored: async () => (this.asks.push(Date.now()), this.stored ? new Response("bytes").body : null),
      lost: async (key, lost) => {
        const outcome = oweLost(this.sql, { org: "org_1", session: "ses_a", surface: "sf_0000000000000001" }, key, lost);
        this.tell();
        return outcome;
      },
    });
    this.show = new Show(JSON.parse(this.kept.saved) as Saved, { send, hold: this.held });
    this.shows.push(this.show);
    this.missed = true;
  }

  /** The log was replaced under the fold: it is given up, and one begun afresh shows the new log. */
  reset(from: { epoch: number; seq: number }) {
    this.show.give({ type: "left" });
    this.kept = { saved: JSON.stringify(fresh({ session: { cwd: "/w", mode: "default" }, from })), cursor: 0 };
    this.hold();
  }

  /** A post of the platform's own. */
  post(key: string, text: string) {
    owePost(this.sql, { org: "org_1", thread, method: "chat.postMessage", args: { channel: "C1", thread_ts: thread.ts, blocks: [text] }, key });
    this.tell();
  }

  /** The object's outbox, on its alarm until the session has been told. */
  private tell() {
    const { dispatch, mine } = this;
    const take = async (call: string, body: unknown) => {
      if (call !== LOST) return void (await sendPost(dispatch, body as ThreadPost));
      await sendLost(mine, body as LostRecord, async (lost) => (this.recorded.push(lost), this.deaf-- > 0 ? "invalid_request" : undefined), () => {});
    };
    void owed.run(mine, take, Date.now(), () => {}).then(() => owed.pending(this.sql, lostGroup("ses_a")) && setTimeout(() => this.tell(), 60_000));
  }

  /** The log as the feed gives it, `ms` apart; then time for all of it to end. */
  async play(entries: Entry[], ms = 90): Promise<string[]> {
    const log = entries.flatMap((e) => ("log" in e ? [e.log] : []));
    this.missed = false;
    for (let i = 0, given = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if ("delta" in entry) {
        if (!this.missed) this.show.give(entry.delta);
      } else {
        given += 1;
        this.upTo(log, given);
      }
      await vi.advanceTimersByTimeAsync(ms);
      this.upTo(log, given);
    }
    // An instance made meanwhile is given what the log holds past what was kept.
    for (let s = 0; s < 900; s += 10) {
      await vi.advanceTimersByTimeAsync(10_000);
      this.upTo(log, log.length);
    }
    const [open, out] = [this.slack.messages.filter((m) => m.open).length, this.show.saved().calls.length];
    return [...this.slack.shown.filter((m) => m), ...(open ? [`${open} still streaming`] : []), ...(out ? [`${out} calls out`] : [])];
  }

  /**
   * Kept inside a block, the first time `when` holds, and gone once all its deltas are shown. The words a person
   * reads just before, the fewest from then until the block's end is given, and those at the end.
   */
  async cut(count: number, when: (saved: Saved) => boolean): Promise<{ before: number; fewest: number; end: string[]; resent: string[] }> {
    const read = () => this.slack.shown.join(" ").match(/w\d+/g)?.length ?? 0;
    const [first, ...rest] = [asked, ...says(count)];
    let snapped = false;
    let said = 0;
    let kept = 0;
    const give = async (entry: Entry) => {
      this.show.give("log" in entry ? entry.log : entry.delta);
      if ("delta" in entry) said += 1;
      for (let ms = 0; ms < 90; ms += 5) {
        const saved = this.show.saved();
        if (!snapped && when(saved)) {
          snapped = true;
          kept = said;
          this.kept = { saved: JSON.stringify(saved), cursor: 0 };
        }
        await vi.advanceTimersByTimeAsync(5);
      }
    };
    await give(first!);
    for (const entry of rest.slice(0, -1)) await give(entry);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(snapped).toBe(true);
    const before = read();
    const calls = this.slack.calls.length;
    this.held = true;
    this.begin();
    this.hold();
    let fewest = before;
    for (let ms = 0; ms < 8_000; ms += 20) {
      // A partial replay arrives before the block ends. Even an idle edit-mode message must wait:
      // its next timed edit would otherwise replace all the visible words with this shorter prefix.
      if (ms === 4_000) this.show.give((rest[1 + kept] as { delta: ShowInput }).delta);
      await vi.advanceTimersByTimeAsync(20);
      fewest = Math.min(fewest, read());
    }
    const resent = this.slack.calls.slice(calls);
    // The block's event, as the reader kept with the fold gives it: what it had not said, the block's end, the whole.
    for (const delta of rest.slice(2 + kept, -1)) this.show.give((delta as { delta: ShowInput }).delta);
    this.show.give(record({ t: "block", phase: "end", id: "b", kind: "text" }));
    await give(rest.at(-1)!);
    await give(ended);
    await vi.advanceTimersByTimeAsync(60_000);
    return { before, fewest, end: this.slack.shown.filter((m) => m), resent };
  }

  private upTo(log: ShowInput[], cursor: number) {
    while (this.kept.cursor < cursor) {
      const show = this.show;
      show.give(log[this.kept.cursor]!);
      this.missed = false;
      if (show !== this.show) continue; // gone inside the step: nothing of it was kept
      this.kept = { saved: JSON.stringify(show.saved()), cursor: this.kept.cursor + 1 };
    }
  }
}

const w = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `w${from + i}`).join(" ");

beforeEach(() => {
  words = 0;
  vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout", "clearTimeout"] });
});
afterEach(() => void vi.useRealTimers());

describe("a thread, from the log to Slack", () => {
  it("shows a turn's text as it comes, and a file below what came before it", async () => {
    const t = new Thread();
    expect(await t.play([asked, ...says(20), file("a.png"), ...says(20), ended])).toEqual([w(1, 20), "a.png", w(21, 40)]);
    expect(t.slack.calls.filter((c) => c === "chat.appendStream").length).toBeGreaterThan(2);
    expect(t.slack.calls).not.toContain("conversations.replies");
  });

  it("the first text leaves before its row is written: a write made first would hold it back until it is durable", async () => {
    const t = new Thread();
    await t.place.ready();
    t.order = [];
    await t.play([asked, ...says(20), ended]);
    expect(t.order.filter((o) => o === "write" || o === "chat.startStream").slice(0, 2)).toEqual(["chat.startStream", "write"]);
  });

  const turn = () => [asked, ...says(20), file("a.png"), ...says(20), ended];
  const methods = ["chat.startStream", "chat.appendStream", "chat.stopStream", "files.getUploadURLExternal", "upload", "files.completeUploadExternal", "agents.sessions.setStatus"];
  for (const [fault, says] of [
    ["limit", "is rate limited"],
    ["lost", "lands and its answer is lost"],
    ["slow", "lands and its answer is given up on after 10 s"],
    ["behind", "lands 3 s after its answer was lost"],
    ["dropped", "never arrives and nothing says so"],
    ["evict", "lands and the object is gone before the answer"],
    ["newer", "is out when another generation takes the thread"],
  ] as const) {
    for (const method of methods) {
      it(`${method} ${says}`, async () => {
        const t = new Thread();
        t.slack.faults = { [method]: [fault] };
        const got = await t.play(turn());
        // A file held up goes below what the agent wrote meanwhile, as one whose upload is slow does today.
        expect(got.filter((m) => m !== "a.png")).toEqual([w(1, 20), w(21, 40)]);
        expect([1, 2]).toContain(got.indexOf("a.png"));
        expect(got).toHaveLength(3);
        expect(t.slack.faults[method]).toEqual([]);
      });
    }
  }

  it("a post found from before an eviction, with less text than there is now, is written whole", async () => {
    const t = new Thread();
    // The second message's first post holds one word; the next object has the whole block by then, and no footer comes to write it again.
    t.slack.faults = { "chat.startStream": Array.from({ length: 5 }, () => "refuse" as const), "chat.postMessage": [undefined, "evict"] };
    expect(await t.play([asked, ...says(20), file("a.png"), ...says(20), file("b.png"), ...says(5), ended])).toEqual([w(1, 20), "a.png", w(21, 40), "b.png", w(41, 45)]);
    expect(t.evictions).toBe(1);
    expect(t.slack.faults["chat.postMessage"]).toEqual([]);
  });

  it("a file whose bytes are not stored yet waits, and what follows it does not", async () => {
    const t = new Thread();
    t.stored = false;
    setTimeout(() => void (t.stored = true), 30_000);
    expect(await t.play(turn())).toEqual([w(1, 20), w(21, 40), "a.png"]);
  });

  it("a file goes to Slack within a fifth of the time its bytes took to be stored", async () => {
    for (const ms of [360, 650, 6_400]) {
      const t = new Thread();
      t.stored = false;
      // From the first ask, which is when the log says the file is shared.
      const push = t.asks.push.bind(t.asks);
      t.asks.push = (at) => (t.asks.length === 0 && setTimeout(() => void (t.stored = true), ms), push(at));
      await t.play(turn());
      expect(t.asks.at(-1)! - t.asks[0]!).toBeGreaterThanOrEqual(ms);
      expect(t.asks.at(-1)! - t.asks[0]!).toBeLessThanOrEqual(ms * 1.2 + 1);
      expect(t.asks.length).toBeLessThan(25);
    }
  });

  const steps = (id: string): Entry => ({ log: record({ t: "tool", id, name: "Bash", input: { command: "sleep 60" } }) });
  const died: Entry = { log: record({ t: "turn_ended", reason: "error", detail: "runtime_failed", last: "gone" }) };
  for (const fault of ["limit", "lost", "dropped", "evict", "newer"] as const) {
    it(`a note comes once, below the turn it is about: ${fault}`, async () => {
      const t = new Thread();
      t.slack.faults = { "chat.postMessage": [fault] };
      expect(await t.play([asked, ...says(20), died])).toEqual([w(1, 20), "gone"]);
      expect(t.slack.faults["chat.postMessage"]).toEqual([]);
    });
    it(`a note that a message waits behind a step comes once: ${fault}`, async () => {
      const t = new Thread();
      t.slack.faults = { "chat.postMessage": [fault] };
      // The step runs until the log ends, 10 s and more after the message.
      const got = await t.play([asked, ...says(5), steps("a"), asked, ...Array.from({ length: 4 }, (): Entry => ({ delta: record({ t: "live", kind: "text", id: "z", delta: "" }) }))], 3_000);
      expect(got.filter((m) => m === "Still")).toHaveLength(1);
      expect(t.slack.faults["chat.postMessage"]).toEqual([]);
    });
  }

  it("a code channel's bar whose answer is lost is set again", async () => {
    const t = new Thread({ channel: true, branch: "main" });
    t.slack.faults = { "agents.conversations.setProperties": ["lost", "dropped"] };
    await t.play([asked, ...says(5), ended]);
    expect(t.slack.bar).toContain("main");
    expect(t.slack.faults["agents.conversations.setProperties"]).toEqual([]);
  });

  const out = (op: string) => (s: Saved) => s.calls.some((c) => c.to === "message" && c.intent.op === op);
  for (const [name, streams, when] of [
    ["its start was out", true, out("start")],
    ["a stream was open and no call out", true, (s: Saved) => s.calls.length === 0 && Object.values(s.fold.msgs).some((m) => m.w.ts !== undefined)],
    ["its post was out", false, out("post")],
    ["an update was out", false, out("update")],
    ["it does not stream and no call was out", false, (s: Saved) => s.calls.length === 0 && Object.values(s.fold.msgs).some((m) => m.w.ts !== undefined)],
  ] as const) {
    it(`a message begun again inside its block never gets shorter: ${name}`, async () => {
      const t = new Thread();
      if (!streams) t.slack.faults = { "chat.startStream": ["refuse"] };
      const { before, fewest, end, resent } = await t.cut(40, when);
      expect(before).toBeGreaterThan(30);
      expect(fewest).toBe(before);
      expect(resent.filter((m) => /chat\.(update|postMessage|startStream)/.test(m))).toEqual([]);
      expect(end).toEqual([w(1, 40)]);
    });
  }

  it("a file Slack refuses is told to the session until the host takes it, however long, and holds nothing back", async () => {
    const t = new Thread();
    t.deaf = 2;
    t.slack.faults = { "files.completeUploadExternal": ["refuse"] };
    expect(await t.play(turn())).toEqual([w(1, 20), w(21, 40)]);
    expect(t.recorded).toHaveLength(3);
    expect(new Set(t.recorded.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(t.recorded[0]).toMatchObject({
      org: "org_1",
      idempotencyKey: expect.stringMatching(/^ses_a\/file\./),
      params: { sessionId: "ses_a", type: "delivery.failed", data: { surfaceId: "sf_0000000000000001", item: { kind: "file", id: "at_a.png" }, code: "restricted_action" } },
    });
  });

  for (const fault of ["lost", "slow", "behind", "dropped", "evict", "newer"] as const) {
    it(`two messages that open the same way stay two, each whole: the second's start, ${fault}`, async () => {
      const t = new Thread();
      const answer = () => ((words = 0), says(5));
      const next = (entries: Entry[]) => JSON.parse(JSON.stringify(entries).replaceAll("trn_1", "trn_2")) as Entry[];
      t.slack.faults = { "chat.startStream": [undefined, fault] };
      expect(await t.play([asked, ...answer(), ended, ...next([asked, ...answer(), ended])], 20)).toEqual([w(1, 5), w(1, 5)]);
      expect(t.slack.faults["chat.startStream"]).toEqual([]);
    });

    it(`another writer's stream that opened the same way 2 s before (every stream opens with the same card) is left as it is: ${fault}`, async () => {
      const t = new Thread();
      t.slack.messages.push({ ts: `${START / 1_000 - 2}.000000`, user: "UBOT", text: "w1 w2 w3 w4 w5 ", blocks: [{ type: "task_update", title: "Started" }], open: false });
      t.slack.faults = { "chat.startStream": [fault] };
      expect(await t.play([asked, ...says(5), ended], 20)).toEqual([w(1, 5), w(1, 5)]);
      expect(t.slack.faults["chat.startStream"]).toEqual([]);
    });
  }

  it("a fold begun afresh leaves the old one's message as it stands and writes its own, under keys of its own", async () => {
    const t = new Thread();
    expect(await t.play([asked, ...says(20).slice(0, -1)])).toEqual([w(1, 20), "1 still streaming"]);
    t.slack.faults = { "files.completeUploadExternal": ["refuse"] };
    t.reset({ epoch: 2, seq: 7 });
    expect(await t.play([asked, ...says(5), file("a.png"), ended])).toEqual([w(1, 20), w(21, 25)]);
    expect(t.recorded.map((r) => r.idempotencyKey)).toEqual([expect.stringMatching(/^ses_a\/.+@2\.7$/)]);
    const keys = t.sql.exec<{ key: string }>("SELECT key FROM _created WHERE key != '' ORDER BY rowid").map((r) => r.key);
    expect(keys[0]).not.toContain("@");
    expect(keys.slice(1).filter((k) => !k.endsWith("@2.7"))).toEqual([]);
    expect(keys.length).toBeGreaterThan(1);
  });

  it("a post of the platform's own goes between, once", async () => {
    const t = new Thread();
    t.slack.faults = { "chat.postMessage": ["lost"] };
    t.post("n", "notice");
    setTimeout(() => t.post("n", "notice"), 10_000);
    expect(await t.play(turn())).toEqual(["notice", w(1, 20), "a.png", w(21, 40)]);
  });

  for (const [fault, says] of [
    ["limit", "the first is held back"],
    ["lost", "the first's answer is lost"],
    ["evict", "the object goes while the first is out"],
    ["dropped", "the first never arrives"],
  ] as const) {
    it(`two posts and then a turn stay in the order they were asked for: ${says}`, async () => {
      const t = new Thread();
      t.slack.faults = { "chat.postMessage": [fault] };
      t.post("z", "notice");
      t.post("a", "gone");
      const got = await t.play(turn());
      // A file held up goes below what the agent wrote meanwhile.
      expect(got.filter((m) => m !== "a.png")).toEqual(["notice", "gone", w(1, 20), w(21, 40)]);
      expect(got.indexOf("a.png")).toBeGreaterThan(2);
      expect(t.slack.faults["chat.postMessage"]).toEqual([]);
    });
  }

  it("posts that had not been sent when the object went are sent in the order they were asked for", async () => {
    const t = new Thread();
    t.slack.faults = { "chat.postMessage": ["limit"] };
    t.post("z", "notice");
    t.post("a", "gone");
    setTimeout(() => t.slack.on.evict(), 1_000);
    expect((await t.play(turn())).slice(0, 2)).toEqual(["notice", "gone"]);
    expect(t.evictions).toBe(1);
  });

  it("redelivering a pending post before eviction keeps its original place and body", async () => {
    const t = new Thread();
    t.slack.faults = { "chat.postMessage": ["limit"] };
    t.post("z", "notice");
    t.post("a", "gone");
    setTimeout(() => t.post("z", "Still"), 300);
    setTimeout(() => t.slack.on.evict(), 1_000);
    expect((await t.play(turn())).slice(0, 2)).toEqual(["notice", "gone"]);
    expect(t.evictions).toBe(1);
  });

  it("a message that had not been sent when the object went comes below the posts that waited behind it, once", async () => {
    const t = new Thread();
    t.slack.faults = { "chat.startStream": ["limit"] };
    setTimeout(() => t.post("n", "notice"), 200);
    setTimeout(() => t.slack.on.evict(), 1_000);
    expect(await t.play(turn())).toEqual(["notice", w(1, 20), "a.png", w(21, 40)]);
    expect(t.evictions).toBe(1);
  });

  it("any run of faults, seeded: the thread ends holding what the log holds, once", async () => {
    const wrong: string[] = [];
    const [from, to] = (process.env.SEEDS ?? "1-200").split("-").map(Number) as [number, number];
    for (let seed = from; seed <= to; seed++) {
      let x = seed;
      const random = () => ((x = (Math.imul(x ^ (x >>> 15), 2_246_822_519) + 0x9e3779b9) | 0) >>> 0) / 2 ** 32;
      words = 0;
      const t = new Thread();
      const kinds: Fault[] = ["limit", "lost", "slow", "behind", "dropped", "evict", "newer"];
      // At most two tries of a call end in doubt: after a third the writer gives up, by design.
      const faulty = () => {
        let doubts = 0;
        return Array.from({ length: 6 }, () => {
          const fault = random() < 0.3 ? kinds[Math.floor(random() * kinds.length)] : undefined;
          return fault && !["evict", "newer"].includes(fault) && ++doubts > 2 ? undefined : fault;
        });
      };
      t.slack.faults = Object.fromEntries([...methods, "conversations.replies"].map((m) => [m, faulty()]));
      const faults = JSON.stringify(t.slack.faults);
      const got = await t.play([asked, ...says(20), file("a.png"), ...says(20), file("b.png"), ...says(5), ended]);
      const files = got.filter((m) => m.endsWith(".png"));
      const below = (name: string, word: string) => got.indexOf(name) > got.findIndex((m) => m.split(" ").includes(word));
      const right = got.filter((m) => !files.includes(m)).join(" ") === w(1, 45) && files.length === 2 && below("a.png", "w20") && below("b.png", "w40");
      if (!right) wrong.push(`${seed}: ${got.join(" | ")}\n   ${faults}`);
    }
    expect(wrong).toEqual([]);
  }, 30_000);
});

describe("Slack delivery boundaries", () => {
  const bot = async () => ({ token: "t", user: "UBOT" });
  const start = { method: "chat.startStream", args: { chunks: [{ type: "markdown_text", text: "Hello" }] } };

  it("starts the request synchronously with a warm token, before the ahead row", async () => {
    const request = vi.fn(async () => ({ ts: "1" }));
    const place = new SlackPlace({ thread, bot, taken: () => false, request });
    await place.ready();
    const sent = place.call(start);
    expect(request).toHaveBeenCalledTimes(1);
    await sent;
  });

  it("never takes the first of two streams with the same opening", async () => {
    const messages = ["Hello Alice", "Hello Bob"].map((text, i) => ({ user: "UBOT", text, ts: String(i) }));
    const place = new SlackPlace({ thread, bot, taken: () => false, request: async () => ({ messages }) });
    await expect(place.find("a", start, START)).rejects.toThrow();
  });

  it("looks beyond the first page for a post and respects its metadata", async () => {
    const { metadata } = named({ method: "chat.postMessage", args: {} }, "a").args;
    const place = new SlackPlace({
      thread, bot, taken: () => false,
      request: async (_token, _method, args) => args.cursor === "more"
        ? { messages: [{ user: "UBOT", ts: "2", metadata }] }
        : { messages: [], response_metadata: { next_cursor: "more" }, has_more: true },
    });
    expect(await place.find("a", { method: "chat.postMessage", args: {} }, START)).toBe("2");
  });

  it("recovers a lost update by repeating it after streaming is refused", async () => {
    const t = new Thread();
    t.slack.faults = { "chat.startStream": ["refuse"], "chat.update": ["lost"] };
    expect(await t.play([asked, ...says(30), ended])).toEqual([w(1, 30)]);
    expect(t.slack.faults["chat.update"]).toEqual([]);
  });
});

it("an overdue recurring tick yields after eight wakes, then catches up on one timer", async () => {
  const saved = fresh({ session: { cwd: "/w", mode: "default" } });
  const show = new Show(saved, { send: () => new Promise(() => {}) });
  saved.fold.timers.push({ kind: "tick", ref: "", due: START - 30_000 });
  show.give({ type: "where", cwd: "/w" });
  expect(saved.fold.timers.map((t) => t.due)).toEqual([START - 6_000]);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(saved.fold.timers.map((t) => t.due)).toEqual([START + 3_000]);
  show.end();
  expect(vi.getTimerCount()).toBe(0);
});

it("counts a join even when another held note is already armed", () => {
  const saved = fresh({ session: { cwd: "/w", mode: "default" } });
  const show = new Show(saved, { send: () => new Promise(() => {}) });
  const message = { type: "message", person: "U1", addressed: true } as const;
  show.give({ ...message, turn: "one" });
  show.give({ ...message, turn: "two" });
  const before = saved.fold.jobs;
  show.give({ ...message, turn: "three" });
  expect(saved.fold.jobs).toBe(before + 1);
  expect(saved.fold.timers.filter((timer) => timer.kind === "held")).toHaveLength(1);
  show.end();
});

it("finds a card by metadata after losing its answer", async () => {
  const t = new Thread();
  t.slack.faults = { "chat.postMessage": ["lost"] };
  const block = { type: "markdown", text: "notice" };
  const card = { log: record({ t: "card", id: "crd_1", text: "notice", blocks: [block] }) };
  expect(await t.play([asked, ...says(5), card, ended])).toEqual([w(1, 5), "notice"]);
  expect(t.slack.calls).toContain("conversations.replies");
});

it("checks authority again after refreshing a revoked token", async () => {
  let current = true;
  let reads = 0;
  const request = vi.fn(async () => {
    throw new SlackApiError("chat.postMessage", "rejected", "token_revoked");
  });
  const place = new SlackPlace({
    thread,
    bot: async () => {
      if (++reads === 2) current = false;
      return { token: String(reads), user: "UBOT" };
    },
    taken: () => false,
    request,
  });
  expect(await place.call({ method: "chat.postMessage", args: {} }, () => current)).toEqual({ did: "refused", code: "stale" });
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([
  ["chat.delete", "message_not_found", "done"],
  ["chat.update", "message_not_found", "refused"],
  ["chat.postMessage", "is_archived", "refused"],
  ["chat.startStream", "token_revoked", "refused"],
  ["chat.appendStream", "request_timeout", "unknown"],
])("classifies %s after %s", async (method, code, did) => {
  const place = new SlackPlace({
    thread,
    bot: async () => ({ token: "t", user: "UBOT" }),
    taken: () => false,
    request: async () => {
      throw new SlackApiError(method, code === "request_timeout" ? "uncertain" : "rejected", code);
    },
  });
  expect(await place.call({ method, args: {} })).toMatchObject({ did });
});

describe("the failure outbox", () => {
  const to = { org: "org_1", session: "ses_a", surface: "sf_0000000000000001" };

  it("keeps the first payload, position and retry deadline when a pending failure replays", async () => {
    const sql = sqlite();
    migrate(sql, [goneTable]);
    oweLost(sql, to, "ses_a/one", { what: "ask", ref: "ask1" });
    oweLost(sql, to, "ses_a/two", { what: "note" });
    const seen: LostRecord[] = [];
    const run = () => owed.run(sql, async (_, body) => {
      seen.push(body as LostRecord);
      if (seen.length === 1) throw new Error("offline");
    }, Date.now(), () => {});
    await run();
    oweLost(sql, to, "ses_a/one", { what: "ask", ref: "ask1", code: "different" });
    await vi.advanceTimersByTimeAsync(59_999);
    await run();
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await run();
    expect(seen.map((r) => r.idempotencyKey)).toEqual(["ses_a/one", "ses_a/one", "ses_a/two"]);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[1]?.params.data).toEqual({ surfaceId: to.surface, item: { kind: "ask", id: "ask1" }, code: null });
  });

  it("retries an unavailable session without holding a later session or another surface's record", async () => {
    const sql = sqlite();
    migrate(sql, [goneTable]);
    oweLost(sql, to, "ses_a/one", { what: "reply" });
    for (const surface of [to.surface, "sf_0000000000000002"]) {
      oweLost(sql, { ...to, session: "ses_b", surface }, "ses_b/one", { what: "card" });
    }
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      await owed.run(sql, async (_, body) => {
        const r = body as LostRecord;
        if (r.params.sessionId === to.session) throw new Error("unavailable");
        seen.push(r.params.data.surfaceId);
      }, Date.now(), () => {});
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(seen).toEqual([to.surface, "sf_0000000000000002"]);
    expect(owed.groups(sql)).toEqual([lostGroup(to.session)]);
  });

  /** A host that knows a key for 24 h after it took it, and what its log holds. */
  const host = () => {
    const taken = new Map<string, number>();
    const log: string[] = [];
    return {
      log,
      take(r: LostRecord) {
        const at = taken.get(r.idempotencyKey);
        if (at !== undefined && Date.now() - at < 24 * 3_600_000) return;
        taken.set(r.idempotencyKey, Date.now());
        log.push(r.idempotencyKey);
      },
    };
  };
  /** The outbox on its alarm, for `hours`. */
  const alarms = async (sql: Sql, record: (r: LostRecord) => Promise<string | undefined>, hours: number) => {
    const events: { event: string; reason?: unknown; count?: unknown; oldest_ms?: unknown }[] = [];
    const emit = (event: string, fields = {}) => void events.push({ event, ...fields });
    for (let minute = 0; minute <= hours * 60; minute++) {
      await owed.run(sql, (_, body) => sendLost(sql, body as LostRecord, record, emit), Date.now(), emit);
      reportLost(sql, emit);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    return events;
  };

  it("keeps the first missing answer across cold alarms and delivers a session restored at minute nine", async () => {
    const db = sqlite();
    migrate(db, STEPS);
    const from = Date.now();
    const minute = 60_000;
    const delivered: string[] = [];
    const dropped: unknown[] = [];
    const emit = (event: string, fields = {}) => {
      if (event === "thread.lost_dropped") dropped.push(fields);
    };
    for (const session of ["gone", "rebuilt", "live"]) oweLost(db, { ...to, session }, session, { what: "reply" });
    const wake = async (at: number) => {
      vi.setSystemTime(from + at * minute);
      // Fresh outbox instance over the same storage. No in-memory state survives.
      const sql: Sql = { ...db };
      migrate(sql, STEPS);
      const record = async (r: LostRecord) => {
        const id = r.params.sessionId;
        if (id === "gone" || (id === "rebuilt" && at < 9)) return "session_not_found";
        delivered.push(id);
        return undefined;
      };
      await clock.run(sql, Date.now(), { owed: () => owed.run(sql, (_, body) => sendLost(sql, body as LostRecord, record, emit), Date.now(), emit) });
    };
    for (const at of [0, 1, 6, 9]) await wake(at);
    expect(delivered).toEqual(["live"]);
    expect(dropped).toEqual([]);
    expect(db.exec("SELECT at FROM lost_gone")).toEqual([{ at: from }, { at: from }]);
    await wake(21);
    expect(delivered).toEqual(["live", "rebuilt"]);
    expect(dropped).toEqual([{ reason: "gone", kind: "message", age_ms: 21 * minute }]);
    expect(owed.groups(db)).toEqual([]);
    expect(db.exec("SELECT key FROM lost_gone")).toEqual([]);
  });

  it("counts ten minutes from the first missing answer, even if that answer came hours after enqueue", async () => {
    const sql = sqlite();
    migrate(sql, STEPS);
    oweLost(sql, to, "ses_a/one", { what: "reply" });
    const r = owed.waiting(sql, LOST).first as LostRecord;
    const record = async () => "session_not_found";
    const emit = vi.fn();
    const first = Date.now() + 2 * 3_600_000;
    for (const elapsed of [0, 599_999]) {
      vi.setSystemTime(first + elapsed);
      await expect(sendLost({ ...sql }, r, record, emit)).rejects.toThrow("session_not_found");
    }
    expect(emit).not.toHaveBeenCalled();
    vi.setSystemTime(first + 600_000);
    await sendLost({ ...sql }, r, record, emit);
    expect(emit).toHaveBeenCalledExactlyOnceWith("thread.lost_dropped", expect.objectContaining({ reason: "gone" }), "warn");
  });

  it("only the local deadline can expire a record, even if the host answers late", async () => {
    const sql = sqlite();
    migrate(sql, STEPS);
    oweLost(sql, to, "ses_a/one", { what: "reply" });
    const r = owed.waiting(sql, LOST).first as LostRecord;
    const emit = vi.fn();
    await expect(sendLost(sql, r, async () => "late", emit)).rejects.toThrow("late");
    expect(emit).not.toHaveBeenCalled();
  });

  it("drops the records of a session the host has not had for ten minutes, each with one event, and no other session's", async () => {
    const sql = sqlite();
    migrate(sql, [goneTable]);
    oweLost(sql, to, "ses_a/one", { what: "reply" });
    oweLost(sql, to, "ses_a/two", { what: "card" });
    oweLost(sql, { ...to, session: "ses_b" }, "ses_b/one", { what: "file" });
    const answers = async (r: LostRecord) => (r.params.sessionId === "ses_a" ? "session_not_found" : "computer_unavailable");
    const dropped = (await alarms(sql, answers, 1)).filter((e) => e.event === "thread.lost_dropped");
    // Each has its own ten minutes, seen at the next try: 0, 1, 6 and 21 minutes after its first.
    expect(dropped).toEqual([
      { event: "thread.lost_dropped", reason: "gone", kind: "message", age_ms: 21 * 60_000 },
      { event: "thread.lost_dropped", reason: "gone", kind: "card", age_ms: 42 * 60_000 },
    ]);
    expect(owed.groups(sql)).toEqual([lostGroup("ses_b")]);
    expect(sql.exec("SELECT key FROM lost_gone")).toEqual([]);
  });

  it("a host that is given the session back within ten minutes has the record, once", async () => {
    const sql = sqlite();
    migrate(sql, [goneTable]);
    oweLost(sql, to, "ses_a/one", { what: "reply" });
    const from = Date.now();
    const { log, take } = host();
    const events = await alarms(sql, async (r) => (Date.now() - from < 5 * 60_000 ? "session_not_found" : void take(r)), 1);
    expect(log).toEqual(["ses_a/one"]);
    expect(events.filter((e) => e.event === "thread.lost_dropped")).toEqual([]);
    expect(owed.groups(sql)).toEqual([]);
  });

  it("whatever the host answers, sends nothing it could have forgotten the key of, and then drops it with one event", async () => {
    const sql = sqlite();
    migrate(sql, [goneTable]);
    oweLost(sql, to, "ses_a/one", { what: "reply" });
    const from = Date.now();
    const sent: number[] = [];
    const { log, take } = host();
    // It takes the record each time and its answer never comes.
    const events = await alarms(sql, async (r) => (sent.push(Date.now() - from), take(r), "computer_unavailable"), 30);
    expect(log).toEqual(["ses_a/one"]);
    expect(sent.length).toBeGreaterThan(20);
    expect(sent.at(-1)).toBeLessThan(LOST_FOR_MS);
    expect(events.filter((e) => e.event !== "thread.lost_owed")).toMatchObject([{ event: "thread.lost_dropped", reason: "late" }]);
    expect(owed.groups(sql)).toEqual([]);
  });

  it("a new turn during an unanswered try still gets a retry after that try fails", async () => {
    const sql = sqlite();
    migrate(sql, STEPS);
    oweLost(sql, to, "ses_a/one", { what: "reply" });
    const first = Promise.withResolvers<string | undefined>();
    const record = vi.fn(async (): Promise<string | undefined> => undefined).mockReturnValueOnce(first.promise);
    const emit = vi.fn();
    const run = () => owed.run(sql, (_, body) => sendLost(sql, body as LostRecord, record, emit), Date.now(), emit);
    const before = run();
    lostDue(sql, to.session);
    const during = run();
    expect(record).toHaveBeenCalledTimes(1);
    first.resolve("computer_unavailable");
    await Promise.all([before, during]);
    expect(record).toHaveBeenCalledTimes(2);
    expect(owed.groups(sql)).toEqual([]);
  });

  it("a refusal every minute through 23 hours ends once by age alone", async () => {
    const sql = sqlite();
    migrate(sql, STEPS);
    oweLost(sql, to, "ses_a/one", { what: "reply" });
    const record = vi.fn(async () => "invalid_request");
    const emit = vi.fn();
    for (let minute = 0; minute <= LOST_FOR_MS / 60_000; minute++) {
      lostDue(sql, to.session);
      await owed.run(sql, (_, body) => sendLost(sql, body as LostRecord, record, emit), Date.now(), emit);
      vi.advanceTimersByTime(60_000);
    }
    expect(record).toHaveBeenCalledTimes(LOST_FOR_MS / 60_000);
    expect(emit.mock.calls).toEqual([["thread.lost_dropped", { reason: "late", kind: "message", age_ms: LOST_FOR_MS }, "warn"]]);
    expect(owed.dead(sql)).toEqual([]);
    expect(owed.groups(sql)).toEqual([]);
  });

  it("a turn of the session has its records tried at once, however often, and begins the ten minutes of a missing session again", async () => {
    const sql = sqlite();
    migrate(sql, STEPS);
    expect(lostDue(sql, to.session)).toBe(false);
    oweLost(sql, to, "ses_a/one", { what: "reply" });
    oweLost(sql, { ...to, session: "ses_b" }, "ses_b/one", { what: "reply" });
    const tried: string[] = [];
    let answer: string | undefined = "session_not_found";
    const emit = vi.fn();
    const run = () => owed.run(sql, (_, body) => sendLost(sql, body as LostRecord, async (r) => (tried.push(r.idempotencyKey), answer), emit), Date.now(), emit);
    await run();
    // A host with a rebuilt disk, asked just before the turn gives it the session: past the ten minutes, and not dropped.
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    tried.length = 0;
    for (let turn = 0; turn < 40; turn++) {
      expect(lostDue(sql, to.session)).toBe(true);
      await run();
      answer = "invalid_request";
    }
    expect(tried.filter((key) => key === "ses_a/one")).toHaveLength(40);
    expect(owed.groups(sql)).toContain(lostGroup(to.session));
    expect(emit).not.toHaveBeenCalledWith("thread.lost_dropped", expect.objectContaining({ kind: "message", reason: "late" }), "warn");
    expect(emit).not.toHaveBeenCalledWith("owed.dead", expect.anything(), "error");
    answer = undefined;
    lostDue(sql, to.session);
    await run();
    expect(owed.groups(sql)).not.toContain(lostGroup(to.session));
  });

  it("the object goes after the host took a record and before its answer: the same call is made again, and the log holds it once", async () => {
    const sql = sqlite();
    migrate(sql, [goneTable]);
    oweLost(sql, to, "ses_a/one", { what: "reply", code: "msg_too_long" });
    const { log, take } = host();
    const sent: LostRecord[] = [];
    void owed.run(sql, (_, body) => sendLost(sql, body as LostRecord, (r) => (sent.push(r), take(r), new Promise(() => {})), () => {}), Date.now(), () => {});
    // Another instance over the same rows; its fold, replayed, says it once more.
    const next: Sql = { ...sql };
    oweLost(next, to, "ses_a/one", { what: "reply", code: "msg_too_long" });
    await vi.advanceTimersByTimeAsync(60_000);
    await alarms(next, async (r) => void (sent.push(r), take(r)), 0);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(log).toEqual(["ses_a/one"]);
    expect(owed.groups(next)).toEqual([]);
  });
});
