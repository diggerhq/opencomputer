import { describe, expect, it } from "vitest";
import { withD1Retry } from "./d1_retry";


// Fake D1 whose executions fail with `failures` errors (in order) before succeeding.
function fakeDB(failures: Error[]) {
  const calls: string[] = [];
  const queue = [...failures];
  const exec = (label: string) => {
    calls.push(label);
    const next = queue.shift();
    return next ? Promise.reject(next) : Promise.resolve({ label });
  };
  const stmt = (sql: string, args: unknown[] = []): D1PreparedStatement =>
    ({
      sql,
      args,
      bind: (...a: unknown[]) => stmt(sql, a),
      first: () => exec(`first:${sql}:${args.join(",")}`),
      all: () => exec(`all:${sql}`),
      run: () => exec(`run:${sql}`),
      raw: () => exec(`raw:${sql}`),
    }) as unknown as D1PreparedStatement;
  const batched: unknown[][] = [];
  const db = {
    prepare: (sql: string) => stmt(sql),
    batch: (stmts: D1PreparedStatement[]) => {
      batched.push(stmts);
      return exec(`batch:${stmts.length}`);
    },
    exec: (sql: string) => exec(`exec:${sql}`),
    withSession: () => db,
  } as unknown as D1Database;
  return { db, calls, batched };
}

const noSleep = { sleep: async () => {} };

describe("withD1Retry", () => {

  it("never retries other errors", async () => {
    const constraint = new Error("D1_ERROR: UNIQUE constraint failed: users.email");
    const { db, calls } = fakeDB([constraint]);
    await expect(withD1Retry(db, noSleep).prepare("INSERT").run()).rejects.toBe(constraint);
    expect(calls).toHaveLength(1);
  });
});
