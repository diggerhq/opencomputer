import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { threadWriterOf, type ActorEnv } from "../src/actors/addresses.js";
import { THREAD_GROUP, intentKey, messageName, type Intent, type ThreadOpen } from "../src/actors/thread-writer/contract.js";
import { STEPS, advance, bind, holds, read } from "../src/actors/thread-writer/store.js";
import { migrate } from "../src/durable/migrations.js";
import { owed } from "../src/durable/outbox.js";
import type { Sql } from "../src/durable/sql.js";

/** `Sql` over node:sqlite, with a transaction that rolls back on a throw as a Durable Object's does. */
function sqlite(): Sql {
  const db = new DatabaseSync(":memory:");
  return {
    exec: <T>(query: string, ...params: unknown[]) => {
      const statement = db.prepare(query);
      if (/^\s*SELECT/i.test(query) || /RETURNING/i.test(query)) return statement.all(...(params as never[])) as T[];
      statement.run(...(params as never[]));
      return [];
    },
    transaction: (fn) => {
      db.exec("BEGIN");
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    arm: () => {},
  };
}

const thread = { team: "T1", channel: "C1", ts: "1700000000.000100" };
const open = (over: Partial<ThreadOpen> = {}): ThreadOpen => ({ org: "org_1", session: "ses_a", surface: { id: "sf_1", thread }, epoch: 1, ...over });

function store(): Sql {
  const sql = sqlite();
  migrate(sql, STEPS);
  return sql;
}

describe("the thread writer's row (design 029, S4)", () => {
  it("is nothing until a session opens the thread, then the runner's at generation 0", () => {
    const sql = store();
    expect(read(sql)).toBeNull();
    bind(sql, open());
    expect(read(sql)).toEqual({ org: "org_1", thread, generation: 0, holder: "runner", session: "ses_a", epoch: 1, cursor: 0, fold: null });
  });

  it("keeps cursor and fold when the same session opens again, at the same epoch or a later one", () => {
    const sql = store();
    bind(sql, open());
    sql.transaction(() => advance(sql, 12, { text: "so far" }));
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

  it("starts from nothing for another session, under the same generation", () => {
    const sql = store();
    bind(sql, open());
    sql.transaction(() => advance(sql, 12, { text: "so far" }));
    bind(sql, open({ session: "ses_b", surface: { id: "sf_2", thread }, epoch: 1 }));
    expect(read(sql)).toMatchObject({ session: "ses_b", epoch: 1, cursor: 0, fold: null, generation: 0 });
  });

  it("refuses another organization's thread, or another thread", () => {
    const sql = store();
    bind(sql, open());
    expect(() => bind(sql, open({ org: "org_2" }))).toThrow(/not org_2's/);
    expect(() => bind(sql, open({ surface: { id: "sf_1", thread: { ...thread, ts: "1700000000.000200" } } }))).toThrow(/1700000000.000200/);
    expect(read(sql)?.org).toBe("org_1");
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
        advance(sql, 5, { text: "hello" });
        owed.add(sql, { group: THREAD_GROUP, key, call: "intent", body: intent });
        throw new Error("the object was evicted");
      }),
    ).toThrow();
    expect(read(sql)).toMatchObject({ cursor: 0, fold: null });
    expect(owed.has(sql, key)).toBe(false);

    sql.transaction(() => {
      advance(sql, 5, { text: "hello" });
      owed.add(sql, { group: THREAD_GROUP, key, call: "intent", body: intent });
      // The same call made again by a re-fold replaces the row.
      owed.add(sql, { group: THREAD_GROUP, key, call: "intent", body: intent });
    });
    expect(read(sql)).toMatchObject({ cursor: 5, fold: { text: "hello" } });
    expect(sql.exec("SELECT 1 FROM _owed WHERE grp = ?", THREAD_GROUP)).toHaveLength(1);
  });
});

describe("a thread writer's address", () => {
  it("is the organization's thread, made beside the hosts", () => {
    const getByName = vi.fn(() => ({}));
    const env = { THREAD_WRITERS: { getByName }, AZURE_COMPUTER_REGION: "eastus" } as unknown as ActorEnv;
    threadWriterOf(env, "org_1", thread);
    expect(getByName).toHaveBeenCalledWith("org_1:T1:C1:1700000000.000100", { locationHint: "enam" });
  });
});
