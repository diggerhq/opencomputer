// Stored records as the feed's rows (spec 35.1).

import type { Origin, Person } from "../../api-objects/objects.js";
import type { Row, SessionRow } from "./contract.js";
import type { Sql } from "../../durable/sql.js";
import { FEED_TABLES, type FeedTable } from "./schema.js";
import { isPublished } from "./bot-state.js";
import { isConversation, type Raw, type SessionRec } from "./records.js";
import { nextCheckIn } from "./check-in.js";
import { iso, isoOrNull } from "./iso.js";
import { parse } from "./parse-json.js";
import { accessView } from "./audience.js";
import { holderOf } from "./conversations.js";
import { attentionRef, emptySummary, statusOf, summaryOf } from "./summary.js";
import { surfacesOf } from "./surfaces.js";
import { runOf, scheduleRow, type ScheduleRec } from "./schedule-rows.js";

const TIMES = new Set(["done_at", "brought_back_at", "earlier_at", "stand_at", "state_at", "at", "created_at", "answered_at"]);
const BOOLS = new Set(["keep", "blocked", "visible"]);
const JSONS: Partial<Record<FeedTable, string[]>> = {
  result: ["meta", "pull"],
  proposal: ["args"],
  doc: ["spans"],
  pref: ["value"],
  op: ["args", "inverse", "fields"],
  need: ["options", "answer", "proposal"],
};
const camel = (column: string): string => column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/**
 * A table's row as the feed sends it: `{ kind, id, version, audience, …fields in camelCase }`.
 * `kind` is the table; `id` the last key column; times are ISO strings; JSON columns are parsed;
 * `result`'s and `proposal`'s own `kind` column is sent as `type`. For `session` use `sessionRow`, for `schedule` `scheduleRow`.
 */
export function feedRow(table: Exclude<FeedTable, "session" | "schedule">, raw: Raw): Row & { audience: string } {
  const keys = FEED_TABLES[table] as readonly string[];
  const out: Row & { audience: string } = { kind: table, id: String(raw[keys[keys.length - 1]!]), version: raw.version, audience: raw.audience };
  const jsons = JSONS[table] ?? [];
  for (const [column, value] of Object.entries(raw)) {
    if (column === "version" || column === "audience" || column === "id") continue;
    const name = column === "kind" ? "type" : camel(column);
    if (TIMES.has(column)) out[name] = isoOrNull(value as number | null);
    else if (BOOLS.has(column)) out[name] = value === 1;
    else if (jsons.includes(column)) out[name] = parse<unknown>(value as string | null, null);
    else out[name] = value;
  }
  // The one member it asks, for who is sent it without its thread: a published bot's conversation asks its person (design 031 2).
  if (table === "need") out.asks = raw.audience.startsWith("member:") ? raw.audience.slice("member:".length) : null;
  return out;
}

/** A session's origin; `dashboard`, stored before the rename, read as `app` (design 022 X14). */
function originOf(s: SessionRec): Origin {
  const origin = parse<Origin>(s.origin, { type: "api", client: null, slack: null });
  return origin.type === "dashboard" ? { ...origin, type: "app" } : origin;
}

/** The `session` feed row and the API's object (spec 35.1, "A feed row"): Org's columns and the stored summary. */
export function sessionRow(sql: Sql, s: SessionRec): SessionRow & Row & { audience: string } {
  const summary = summaryOf(s);
  const owner: Person = { id: s.owner, name: s.owner_name ?? "", email: s.owner_email };
  const created = iso(s.created_at);
  return {
    kind: "session",
    version: s.version,
    audience: s.audience,
    id: s.id,
    title: s.title ?? summary.agentTitle ?? summary.title ?? "Untitled",
    status: statusOf(summary),
    archived: s.done_at !== null,
    aside: s.aside !== null && s.aside === attentionRef(summary.asks),
    owner,
    origin: originOf(s),
    settings: summary.settings ?? emptySummary({}, null).settings!,
    metadata: parse<Record<string, string>>(s.metadata, {}),
    activeTurnId: summary.activeTurnId,
    queued: summary.queued,
    asks: summary.asks,
    subagents: summary.subagents,
    lastTurn: summary.lastTurn,
    lastText: summary.lastText,
    context: summary.context,
    lastSeq: summary.lastSeq,
    logEpoch: summary.logEpoch,
    epochStartSeq: summary.epochStartSeq,
    createdAt: created,
    lastActiveAt: summary.lastActiveAt ?? created,
    syncedAt: summary.syncedAt,
    urls: { dashboard: null },
    access: accessView(s),
    surfaces: surfacesOf(sql, s.id),
    titleBy: s.title_by,
    agentTitle: summary.agentTitle ?? null,
    lastAgentSeq: summary.lastAgentSeq ?? 0,
    blocked: s.blocked === 1,
    inbox: summary.inbox ?? [],
    machine: s.machine,
    // `role` is no longer written (design 026 6.1): null, but for a start session nothing was sent to,
    // which is no thread and which the alarm of the step removes (work 174 5.1, rule 9).
    role: s.role === "start" ? "start" : null,
    parentSession: s.parent_session,
    position: s.position,
    placedBy: s.placed_by,
    doneAt: isoOrNull(s.done_at),
    doneBy: s.done_by,
    outcome: s.outcome,
    keep: s.keep === 1,
    bot: s.bot === 1,
    published: isPublished(s),
    // Only while it is one: a thread that kept its key beneath a thread that is no bot now says nothing of it.
    conversation: isConversation(sql, s) ? s.conversation_key : null,
    holder: holderOf(s),
    botFromSeq: s.bot_from_seq,
    checkAt: isoOrNull(nextCheckIn(sql, s)),
    broughtBackAt: isoOrNull(s.brought_back_at),
    earlierAt: isoOrNull(s.earlier_at),
    thingSince: isoOrNull(s.thing_since),
    wasTrack: s.was_track,
    page: { summary: s.page_summary, at: isoOrNull(s.page_summary_at), replies: parse<string[]>(s.page_replies, []), hiddenAt: isoOrNull(s.page_hidden_at) },
    runOf: runOf(sql, s.run_of),
  };
}

/** The row of any feed table, by its stored record. */
export function rowOf(sql: Sql, table: FeedTable, raw: Raw): Row & { audience: string } {
  if (table === "session") return sessionRow(sql, raw as unknown as SessionRec);
  return table === "schedule" ? scheduleRow(sql, raw as unknown as ScheduleRec) : feedRow(table, raw);
}

/** A row for a client: without `audience` (spec 35.1). */
export function forClient<T extends Row>(row: T): T {
  const { audience: _audience, ...rest } = row;
  return rest as T;
}
