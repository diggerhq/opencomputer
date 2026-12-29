import { DatabaseSync } from "node:sqlite";

import type { Sql } from "../../src/durable/sql.js";

/** `Sql` over node:sqlite, with a transaction that rolls back on a throw as a Durable Object's does. */
export function sqlite(): Sql {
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
