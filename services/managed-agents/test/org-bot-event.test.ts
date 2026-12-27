import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { STEPS, addConversations, completeFolded } from "../src/actors/org/schema.js";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";

/** A bot's feed (design 028 3.2), on a real Durable Object's storage: what a cursor into it rests on. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let made = 0;

async function withOrg<T>(fn: (sql: Sql) => T, steps = STEPS): Promise<T> {
  made += 1;
  return runInDurableObject(ORGS.getByName(`bot-event-${made}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, steps);
    try {
      return fn(sql);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const write = (sql: Sql, bot: string, key: string, sessionId = bot): number | null =>
  sql.exec<{ n: number }>(
    "INSERT INTO bot_event (bot, key, type, session_id, data, at) VALUES (?, ?, 'message.received', ?, '{}', 1) ON CONFLICT(key) DO NOTHING RETURNING n",
    bot,
    key,
    sessionId,
  )[0]?.n ?? null;

describe("bot_event", () => {
  it("never gives a place twice: not for a key written again, and not after the newest row went with its session", async () => {
    await withOrg((sql) => {
      const first = write(sql, "cs_b", "cs_c:1:1", "cs_c")!;
      const other = write(sql, "cs_other", "cs_o:1:1")!;
      const second = write(sql, "cs_b", "cs_c:1:2", "cs_c")!;
      expect(first < other && other < second).toBe(true);
      // The same fact, sent again, is no second event.
      expect(write(sql, "cs_b", "cs_c:1:2", "cs_c")).toBeNull();
      expect(sql.exec("SELECT n FROM bot_event WHERE bot = 'cs_b' ORDER BY n")).toEqual([{ n: first }, { n: second }]);
      // The conversation is deleted, and its rows with it: the bot's newest among them.
      sql.exec("DELETE FROM bot_event WHERE session_id = 'cs_c' OR bot = 'cs_c'");
      expect(write(sql, "cs_b", "cs_d:1:1", "cs_d")!).toBeGreaterThan(second);
      // Also with the table empty.
      sql.exec("DELETE FROM bot_event");
      expect(write(sql, "cs_b", "cs_d:1:2", "cs_d")!).toBeGreaterThan(second + 1);
    });
  });

  it("is added once, whichever way a store comes to it", async () => {
    await withOrg((sql) => {
      addConversations(sql);
      completeFolded(sql);
      expect(sql.exec<{ name: string }>("PRAGMA table_info(session)").filter((c) => ["conversation_key", "told", "telling"].includes(c.name))).toHaveLength(3);
      expect(sql.exec("SELECT conversation_key, told, telling FROM session")).toEqual([]);
    });
  });
});
