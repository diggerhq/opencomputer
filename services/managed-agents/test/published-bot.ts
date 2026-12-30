import type { BotAudience } from "../src/api-objects/bot.js";
import { admissionChanged } from "../src/actors/org/bot-state.js";
import { becomeBot } from "../src/actors/org/conversations.js";
import { readSession } from "../src/actors/org/records.js";
import { startThread } from "../src/actors/org/start-thread.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import type { Sql } from "../src/durable/sql.js";

/** A published bot of usr_a, made as the route that publishes will make one: closed (`publish`), then opened (`open`). */
export function publish(sql: Sql, id: string, machine: string, from: string | null = null, audience: BotAudience = "org"): void {
  transact(sql, Date.now(), (tx) => {
    const n = { id, owner: "usr_a", origin: { type: "api" } as never, machine, createdBy: "user:usr_a", summary: emptySummary({}, null), audience: "member:usr_a", writers: ["user:usr_a"], bot: true, published: { audience, from } };
    becomeBot(tx, startThread(tx, n));
  });
}

export function open(sql: Sql, id: string): void {
  transact(sql, Date.now(), (tx) => {
    tx.sql.exec("UPDATE session SET opened_at = 1 WHERE id = ?", id);
    admissionChanged(tx, readSession(tx.sql, id)!);
  });
}

/** Who may talk to it from now on, as the route that changes a bot's audience will write it. */
export function setAudience(sql: Sql, id: string, audience: BotAudience): void {
  transact(sql, Date.now(), (tx) => {
    tx.sql.exec("UPDATE session SET bot_audience = ? WHERE id = ?", JSON.stringify(audience), id);
    admissionChanged(tx, readSession(tx.sql, id)!);
  });
}
