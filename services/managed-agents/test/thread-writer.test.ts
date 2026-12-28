import { describe, expect, it, vi } from "vitest";

import { threadWriterOf, type ActorEnv } from "../src/actors/addresses.js";
import { REREAD_PURPOSE, THREAD_GROUP, intentKey, messageName, type Intent, type ThreadOpen } from "../src/actors/thread-writer/contract.js";
import { STEPS, about as aboutOf, advance, bind, erase, holds, mark, marked, read, retired } from "../src/actors/thread-writer/store.js";
import { alarms } from "../src/durable/alarms.js";
import { migrate } from "../src/durable/migrations.js";
import { owed } from "../src/durable/outbox.js";
import type { Sql } from "../src/durable/sql.js";
import { sqlite } from "./fixtures/sqlite.js";

const thread = { team: "T1", channel: "C1", ts: "1700000000.000100" };
const about = { facts: { agent: "coder", model: "m" }, title: "A thread", starter: "U1" } as unknown as ThreadOpen["about"];
const open = (over: Partial<ThreadOpen> = {}): ThreadOpen => ({ org: "org_1", machine: "m_1", session: "ses_a", surface: { id: "sf_1", thread }, epoch: 1, dispatched: 1, head: 0, about, ...over });

function store(): Sql {
  const sql = sqlite();
  migrate(sql, STEPS);
  return sql;
}

const mine = { session: "ses_a", generation: 0, holder: "runner" as const };

describe("the thread writer's row (design 029, S4)", () => {
  it("is nothing until a session opens the thread, then the runner's at generation 0", () => {
    const sql = store();
    expect(read(sql)).toBeNull();
    bind(sql, open());
    expect(read(sql)).toEqual({ org: "org_1", machine: "m_1", thread, generation: 0, holder: "runner", session: "ses_a", epoch: 1, cursor: 0, fold: null });
  });

  it("keeps cursor and fold when the same session opens again, at the same epoch or a later one", () => {
    const sql = store();
    bind(sql, open());
    sql.transaction(() => advance(sql, mine, { epoch: 1, cursor: 12 }, { text: "so far" }));
    bind(sql, open());
    bind(sql, open({ epoch: 3 }));
    expect(read(sql)).toMatchObject({ session: "ses_a", epoch: 3, cursor: 12, fold: { text: "so far" } });
  });

  it("ignores an open that names an earlier epoch", () => {
    const sql = store();
    bind(sql, open({ epoch: 3 }));
    bind(sql, open({ epoch: 2 }));
    expect(read(sql)?.epoch).toBe(3);
  });

  it("drops an `open` of an earlier dispatch that arrives after a later turn's; the same one said again is taken", () => {
    const sql = store();
    const first = open({ dispatched: 10 });
    const second = open({ dispatched: 11, about: { ...about, title: "Second" } });
    bind(sql, first);
    expect(bind(sql, second)).toBeUndefined();
    expect(bind(sql, { ...first, machine: "m_0" })).toBe("late");
    expect([aboutOf(sql)?.title, read(sql)?.machine]).toEqual(["Second", "m_1"]);
    expect(bind(sql, second)).toBeUndefined();
    // The first the writer hears is the later one: the earlier is late all the same.
    const fresh = store();
    bind(fresh, second);
    expect(bind(fresh, first)).toBe("late");
    expect(aboutOf(fresh)?.title).toBe("Second");
  });

  it("refuses another session, another thread and another organization, and keeps what it has", () => {
    const sql = store();
    bind(sql, open());
    sql.transaction(() => advance(sql, mine, { epoch: 1, cursor: 12 }, { text: "so far" }));
    expect(bind(sql, open({ session: "ses_b" }))).toBe("session");
    expect(bind(sql, open({ org: "org_2" }))).toBe("thread");
    expect(bind(sql, open({ surface: { id: "sf_1", thread: { ...thread, ts: "1700000000.000200" } } }))).toBe("thread");
    expect(read(sql)).toMatchObject({ org: "org_1", thread, session: "ses_a", cursor: 12, fold: { text: "so far" } });
  });

  it("holds no generation while the runner writes the thread", () => {
    const sql = store();
    expect(holds(sql, 0)).toBe(false);
    bind(sql, open());
    expect(holds(sql, 0)).toBe(false);
    sql.exec("UPDATE thread SET holder = 'platform', generation = 1 WHERE k = 1");
    expect(holds(sql, 0)).toBe(false);
    expect(holds(sql, 1)).toBe(true);
  });

  it("commits cursor, fold and the calls they owe together, or none of them", () => {
    const sql = store();
    bind(sql, open());
    const intent: Intent = { op: "post", blocks: [], placeholder: false };
    const key = intentKey(messageName("tn_1", 1), 1);
    expect(() =>
      sql.transaction(() => {
        advance(sql, mine, { epoch: 1, cursor: 5 }, { text: "hello" });
        owed.add(sql, { group: THREAD_GROUP, key, call: "intent", body: intent });
        throw new Error("the object was evicted");
      }),
    ).toThrow();
    expect(read(sql)).toMatchObject({ cursor: 0, fold: null });
    expect(owed.has(sql, key)).toBe(false);

    sql.transaction(() => {
      advance(sql, mine, { epoch: 1, cursor: 5 }, { text: "hello" });
      owed.add(sql, { group: THREAD_GROUP, key, call: "intent", body: intent });
      // The same call made again by a re-fold replaces the row.
      owed.add(sql, { group: THREAD_GROUP, key, call: "intent", body: intent });
    });
    expect(read(sql)).toMatchObject({ cursor: 5, fold: { text: "hello" } });
    expect(sql.exec("SELECT 1 FROM _owed WHERE grp = ?", THREAD_GROUP)).toHaveLength(1);
  });
});

describe("a retired writer", () => {
  it("keeps nothing but that it is retired, and takes no session again", () => {
    const sql = store();
    bind(sql, open());
    owed.add(sql, { group: THREAD_GROUP, call: "post", body: {} });
    alarms.set(sql, "owed", 1);
    // The catch-up alarm and the turn it was armed for go with the rest.
    alarms.set(sql, REREAD_PURPOSE, 1);
    mark(sql, 1, 4);
    expect(holds(sql)).toBe(true);
    erase(sql);
    erase(sql);
    expect([retired(sql), read(sql), owed.groups(sql), sql.exec("SELECT * FROM _alarm")]).toEqual([true, null, [], []]);
    expect(holds(sql)).toBe(false);
    expect(bind(sql, open())).toBe("retired");
    expect([read(sql), marked(sql)]).toEqual([null, null]);
  });
});

describe("a thread writer's address", () => {
  it("is its id, reached beside the hosts", () => {
    const get = vi.fn(() => ({}));
    const env = { THREAD_WRITERS: { get, idFromString: (id: string) => id }, AZURE_COMPUTER_REGION: "eastus" } as unknown as ActorEnv;
    threadWriterOf(env, "abc");
    expect(get).toHaveBeenCalledWith("abc", { locationHint: "enam" });
  });
});
