import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type Call, Dispatch, dispatchTable, LANDING_MS, type Reply, UNREADABLE_MS } from "../src/durable/dispatch.js";
import { migrate } from "../src/durable/migrations.js";
import { owed } from "../src/durable/outbox.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";

/** The ordered writer's calls (work 211, S6): whatever happens to a call, the place ends holding each thing once. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;

type Fault = "limit" | "lost" | "dropped" | "hang" | "refuse";

/** A thread outside: it keeps what lands, and the next calls of a method can be made to go wrong. */
class Thread {
  messages: { id: string; key: unknown; text: string }[] = [];
  calls: string[] = [];
  faults: Record<string, Fault[]> = {};
  generation = 1;
  clock = 1_000_000;
  reads = 0;
  unreadable = false;
  recovered: string[] = [];
  blind: string[] = [];
  /** Runs while a call is out, after it landed. */
  during?: () => void;
  /** Runs while the thread is read. */
  reading?: () => void;

  dispatch(sql: Sql): Dispatch {
    return new Dispatch(sql, {
      call: (call) => this.call(call),
      find: async (key) => {
        this.reads += 1;
        this.reading?.();
        if (this.unreadable) throw new Error("ratelimited");
        return this.messages.find((m) => m.key === key)?.id;
      },
      holds: (generation) => generation === undefined || generation === this.generation,
      recovered: (what) => void this.recovered.push(what),
      blind: (method: string) => void this.blind.push(method),
      now: () => this.clock,
      sleep: async (ms) => void (this.clock += ms),
    });
  }

  private async call({ method, args }: Call): Promise<Reply> {
    this.calls.push(method);
    const fault = this.faults[method]?.shift();
    if (fault === "limit") return { did: "limited", ms: 30_000 };
    if (fault === "refuse") return { did: "refused", code: "channel_not_found" };
    if (fault === "dropped") return { did: "unknown", code: "transport" };
    const id = this.land(method, args);
    this.during?.();
    if (fault === "hang") return new Promise(() => undefined);
    return fault === "lost" ? { did: "unknown", code: "request_timeout" } : { did: "done", ...(id ? { id } : {}) };
  }

  private land(method: string, args: Record<string, unknown>): string | undefined {
    const text = String(args.text);
    if (method === "post") {
      this.messages.push({ id: `m${this.messages.length + 1}`, key: args.key, text });
      return this.messages.at(-1)!.id;
    }
    const message = this.messages.find((m) => m.id === args.id);
    if (message) message.text = method === "append" ? message.text + text : text;
    return undefined;
  }

  get texts() {
    return this.messages.map((m) => m.text);
  }
}

const post = (key: string, text: string): Call => ({ method: "post", args: { key, text } });
const append = (id: string, text: string): Call => ({ method: "append", args: { id, text } });
const update = (id: string, text: string): Call => ({ method: "update", args: { id, text } });

async function withThread(name: string, fn: (sql: Sql, thread: Thread) => Promise<void>): Promise<void> {
  await runInDurableObject(ORGS.getByName(`dispatch-${name}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, []);
    dispatchTable(sql);
    await fn(sql, new Thread());
  });
}

describe("dispatch", () => {
  it("sends in the order asked, and writes nothing for an append or an edit", async () => {
    await withThread("order", async (sql, thread) => {
      const statements: string[] = [];
      const counted: Sql = { ...sql, exec: (query, ...params) => (statements.push(query), sql.exec(query, ...params)) };
      const d = thread.dispatch(counted);
      expect(await d.create("a", post("a", "one"), 1)).toEqual({ type: "done", id: "m1" });
      statements.length = 0;
      await Promise.all([d.once(append("m1", " two"), 1), d.once(append("m1", " three"), 1), d.repeat(update("m1", "whole"), 1), d.once(append("m1", "!"), 1)]);
      expect(thread.calls).toEqual(["post", "append", "append", "update", "append"]);
      expect(thread.texts).toEqual(["whole!"]);
      expect(statements).toEqual([]);
    });
  });

  it("says what was created since a time, with or without an answer, and not its own mark", async () => {
    await withThread("since", async (sql, thread) => {
      const d = thread.dispatch(sql);
      d.ahead();
      await d.create("a", post("a", "one"), 1);
      thread.clock += 1_000;
      const later = thread.clock;
      await d.create("b", post("b", "two"), 1);
      // One that went and whose answer no instance heard.
      sql.exec("INSERT INTO _created (key, call, at, sends) VALUES ('c', ?, ?, 1)", JSON.stringify(post("c", "three")), later + 5);
      expect(thread.dispatch(sql).since(later)).toEqual([
        { key: "b", call: post("b", "two"), id: "m2" },
        { key: "c", call: post("c", "three") },
      ]);
      expect(d.since(0).map((c) => c.key)).toEqual(["a", "b", "c"]);
    });
  });

  it("a rate limit holds what follows until its time, and the call lands once", async () => {
    await withThread("limit", async (sql, thread) => {
      const d = thread.dispatch(sql);
      await d.create("a", post("a", "one"), 1);
      const from = thread.clock;
      thread.faults = { append: ["limit"] };
      await Promise.all([d.once(append("m1", " two"), 1), d.once(append("m1", " three"), 1)]);
      expect(thread.texts).toEqual(["one two three"]);
      expect(thread.clock - from).toBe(30_000);
      thread.faults = { post: ["limit"] };
      expect(await d.create("b", post("b", "next"), 1)).toEqual({ type: "done", id: "m2" });
      expect(thread.texts).toEqual(["one two three", "next"]);
      expect(thread.reads).toBe(0);
    });
  });

  it("a lost answer: a create is found or sent again, an edit is repeated, an append is the caller's", async () => {
    await withThread("lost", async (sql, thread) => {
      const d = thread.dispatch(sql);
      thread.faults = { post: ["lost", "dropped"], update: ["lost"], append: ["lost"] };
      expect(await d.create("a", post("a", "one"), 1)).toEqual({ type: "done", id: "m1" });
      expect(thread.calls).toEqual(["post"]);
      const from = thread.clock;
      expect(await d.create("b", post("b", "two"), 1)).toEqual({ type: "done", id: "m2" });
      expect(thread.clock - from).toBeGreaterThanOrEqual(LANDING_MS);
      expect(thread.blind).toEqual([]);
      expect(await d.repeat(update("m1", "one, edited"), 1)).toEqual({ type: "done" });
      expect(await d.once(append("m2", "!"), 1)).toEqual({ type: "unknown" });
      expect(thread.texts).toEqual(["one, edited", "two!"]);
    });
  });

  it("a create that cannot be looked for is sent again after a bounded wait, and given up after three", async () => {
    await withThread("unreadable", async (sql, thread) => {
      const d = thread.dispatch(sql);
      thread.unreadable = true;
      thread.faults = { post: ["dropped"] };
      const from = thread.clock;
      expect(await d.create("a", post("a", "one"), 1)).toEqual({ type: "done", id: "m1" });
      expect(thread.clock - from).toBeGreaterThanOrEqual(UNREADABLE_MS);
      expect(thread.reads).toBeLessThanOrEqual(8);
      thread.unreadable = false;
      thread.faults = { post: ["dropped", "dropped", "dropped"], update: ["refuse"] };
      expect(await d.create("b", post("b", "two"), 1)).toEqual({ type: "failed", code: "unknown_outcome" });
      expect(await d.repeat(update("m1", "x"), 1)).toEqual({ type: "failed", code: "channel_not_found" });
      expect(thread.texts).toEqual(["one"]);
    });
  });

  it("a create that landed and cannot be looked for is there alone for two minutes, and then twice", async () => {
    await withThread("unreadable-landed", async (sql, thread) => {
      const d = thread.dispatch(sql);
      const from = thread.clock;
      const sent: number[] = [];
      thread.during = () => void sent.push(thread.clock - from);
      thread.unreadable = true;
      thread.faults = { post: ["lost"] };
      expect(await d.create("a", post("a", "one"), 1)).toEqual({ type: "done", id: "m2" });
      expect(sent).toHaveLength(2);
      expect(sent[1]).toBeGreaterThanOrEqual(UNREADABLE_MS);
      expect(thread.texts).toEqual(["one", "one"]);
      expect(thread.blind).toEqual(["post"]);
    });
  });

  it("a limit on a blind retry keeps the earlier send searchable when history returns", async () => {
    await withThread("blind-limit", async (sql, thread) => {
      const d = thread.dispatch(sql);
      const from = thread.clock;
      thread.unreadable = true;
      thread.faults = { post: ["lost", "limit"] };
      thread.reading = () => {
        if (thread.clock - from >= UNREADABLE_MS + 30_000) thread.unreadable = false;
      };
      expect(await d.create("a", post("a", "one"), 1)).toEqual({ type: "done", id: "m1" });
      expect(thread.calls).toEqual(["post", "post"]);
      expect(thread.texts).toEqual(["one"]);
      expect(thread.blind).toEqual([]);
    });
  });

  it("evicted while a create is out: the next instance finds it, and says when it holds something older", async () => {
    await withThread("evicted", async (sql, thread) => {
      thread.faults = { post: ["hang"] };
      void thread.dispatch(sql).create("a", post("a", "one"), 1);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(thread.texts).toEqual(["one"]);
      const d = thread.dispatch(sql);
      expect(await d.create("a", post("a", "one two"), 1)).toEqual({ type: "done", id: "m1", earlier: true });
      expect(await d.repeat(update("m1", "one two"), 1)).toEqual({ type: "done" });
      expect(thread.texts).toEqual(["one two"]);
    });
  });

  it("ahead, a create leaves before its row is written; a replay checks missing keys until level", async () => {
    await withThread("ahead", async (sql, thread) => {
      const order: string[] = [];
      const d = thread.dispatch({ ...sql, exec: (query, ...params) => (/^(INSERT|UPDATE)/.test(query) && order.push("write"), sql.exec(query, ...params)) });
      d.ahead();
      order.length = 0;
      thread.during = () => void order.push("call");
      expect(await d.create("a", post("a", "one"), 1)).toEqual({ type: "done", id: "m1" });
      expect(await d.create("b", post("b", "two"), 1)).toEqual({ type: "done", id: "m2" });
      expect(order).toEqual(["call", "write", "write", "call", "write", "write"]);
      expect(thread.reads).toBe(0);

      // Sent, and evicted before the row said so. An owed post before it does not use up the look.
      thread.messages.push({ id: "m3", key: "c", text: "thr" });
      const next = thread.dispatch(sql);
      next.ahead();
      await next.owed(post("n", "notice"), "n");
      expect(await next.create("c", post("c", "three"), 1)).toEqual({ type: "done", id: "m3", earlier: true });
      expect(await next.create("d", post("d", "four"), 1)).toEqual({ type: "done", id: "m5" });
      expect(thread.reads).toBe(2);

      // Ended in order: the next instance has nothing to look for.
      next.level();
      const later = thread.dispatch(sql);
      later.ahead();
      await later.create("e", post("e", "five"), 1);
      expect(thread.reads).toBe(2);

      await thread.dispatch(sql).create("f", post("f", "six"), 1);
      thread.unreadable = true;
      await thread.dispatch(sql).create("g", post("g", "seven"), 1);
      expect(thread.recovered).toEqual(["found", "absent", "absent", "unreadable"]);
    });
  });

  it("a newer generation while a create is out: the old one learns nothing and sends nothing more; the new one takes the message over", async () => {
    await withThread("generation", async (sql, thread) => {
      const d = thread.dispatch(sql);
      thread.during = () => void (thread.generation = 2);
      const old = [d.create("a", post("a", "one"), 1), d.once(append("m1", " old"), 1)];
      const next = d.create("a", post("a", "one"), 2);
      expect(await Promise.all(old)).toEqual([{ type: "stale" }, { type: "stale" }]);
      expect(await next).toEqual({ type: "done", id: "m1", earlier: true });
      expect(thread.calls).toEqual(["post"]);
      expect(thread.texts).toEqual(["one"]);
    });
  });

  it("a newer generation while a lost create is looked for: the old one does not send it again", async () => {
    await withThread("generation-look", async (sql, thread) => {
      // Lost, looked for until it counts as not there, and taken over during that last look.
      const from = thread.clock;
      thread.faults = { post: ["dropped"] };
      thread.reading = () => void (thread.clock - from >= LANDING_MS && (thread.generation = 2));
      expect(await thread.dispatch(sql).create("a", post("a", "one"), 1)).toEqual({ type: "stale" });
      expect(thread.calls).toEqual(["post"]);

      // The look an instance makes when the one before it was ahead.
      thread.reading = undefined;
      thread.dispatch(sql).ahead();
      const next = thread.dispatch(sql);
      thread.reading = () => void (thread.generation = 3);
      expect(await next.create("b", post("b", "two"), 2)).toEqual({ type: "stale" });
      expect(thread.calls).toEqual(["post"]);
    });
  });

  it("what goes beside the queue holds nothing back: a status only while it is the latest, long work until it is through", async () => {
    await withThread("beside", async (sql, thread) => {
      const d = thread.dispatch(sql);
      await d.create("a", post("a", "one"), 1);
      let latest = 1;
      thread.faults = { update: ["lost"] };
      thread.during = () => void (latest = 2);
      const said = [d.aside(update("m1", "old"), 1, () => latest === 1), d.aside(update("m1", "new"), 1, () => latest === 2)];
      expect(await Promise.all(said)).toEqual([{ type: "done" }, { type: "done" }]);
      expect(thread.calls).toEqual(["post", "update", "update"]);
      expect(thread.texts).toEqual(["new"]);

      let tries = 0;
      let through = (_: Reply) => {};
      const work = d.apart(() => (++tries === 1 ? Promise.resolve({ did: "unknown", code: "transport" }) : new Promise((resolve) => void (through = resolve))), 1);
      await d.create("b", post("b", "two"), 1);
      expect(thread.texts).toEqual(["new", "two"]);
      through({ did: "done", id: "F1" });
      expect(await work).toEqual({ type: "done", id: "F1" });
      expect(tries).toBe(2);
    });
  });

  it("an owed post holds its place through a limit and recovery", async () => {
    await withThread("owed", async (sql, thread) => {
      const d = thread.dispatch(sql);
      const run = (now: number) => owed.run(sql, (_call, body) => d.owed((body as { call: Call }).call, (body as { key?: string }).key).then(() => {}), now, () => undefined);
      const owe = (key: string, text: string) => owed.add(sql, { group: "posts", call: "post", body: { key, call: post(key, text) }, at: 0, schedule: [1_000, 1_000, 1_000] });
      owe("n1", "notice");
      const running = run(Date.now());
      await d.create("a", post("a", "answer"), 1);
      await running;
      expect(thread.texts).toEqual(["notice", "answer"]);

      thread.faults = { post: ["limit", "dropped", "lost"] };
      owe("n2", "second");
      await Promise.all([run(Date.now()), d.once(append("m2", " goes on"), 1)]);
      expect(thread.calls.slice(-4)).toEqual(["post", "post", "post", "append"]);
      expect(thread.texts).toEqual(["notice", "answer goes on", "second"]);
      await run(Date.now() + 5_000);
      expect(thread.texts).toEqual(["notice", "answer goes on", "second"]);
      expect(owed.pending(sql, "posts")).toBe(false);

      thread.faults = { post: ["refuse"] };
      expect(await d.owed(post("n3", "never"), "n3")).toBe("channel_not_found");
    });
  });
});

it("releases the queue after persistent limits", async () => {
  await withThread("persistent-limit", async (sql, thread) => {
    thread.faults = { post: Array(20).fill("limit") };
    const d = thread.dispatch(sql);
    expect(await d.create("a", post("a", "one"), 1)).toMatchObject({ type: "failed" });
    expect(await d.repeat(update("1", "two"), 1)).toEqual({ type: "done" });
  });
});

it("searches from the send even when the timeout is longer than clock skew", async () => {
  await withThread("long-timeout", async (sql, thread) => {
    const sent = thread.clock;
    let sends = 0;
    const d = new Dispatch(sql, {
      holds: () => true,
      now: () => thread.clock,
      sleep: async (ms) => void (thread.clock += ms),
      call: async () => {
        sends++;
        thread.clock += 10_000;
        return { did: "unknown", code: "timeout" };
      },
      find: async (_key, _call, since) => since <= sent ? "1" : undefined,
    });
    expect(await d.create("a", post("a", "once"), 1)).toEqual({ type: "done", id: "1" });
    expect(sends).toBe(1);
  });
});

it("does not spend the recovery lookup on a file that becomes ready first on replay", async () => {
  await withThread("reordered", async (sql, thread) => {
    thread.dispatch(sql).ahead();
    thread.messages.push({ id: "m1", key: "a", text: "already there" });
    const next = thread.dispatch(sql);
    await next.create("file", post("file", "file"), 1);
    await next.create("a", post("a", "already there"), 1);
    expect(thread.texts).toEqual(["already there", "file"]);
  });
});
