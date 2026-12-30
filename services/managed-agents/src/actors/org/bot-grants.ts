// What a published bot can use, for its owner to change, and who it talks to (design 031 3.1, 7); and the card, which is
// what anyone it talks to may know of that.
//
// Invariants:
// - the entries are in their stores, which the Computer reads and writes as one list. Org keeps none of them: it says
//   who may, counts the changes (`session.grants_rev`) and puts each on the bot's feed;
// - only the bot's owner, or their key, reads the list or changes it. No agent does: one asks (asks.ts);
// - `rev` moves with every change of the list or of the audience, after it is made, and a write that names an earlier
//   one is refused: its owner was looking at something else. A change that an object's end cut off between the store
//   and here is in the list, and only its event is missing;
// - what a bot uses, and whom it answers, change one at a time (durable-object.ts `inTurn`), since a connection that
//   everyone is to get answers from needs an admin's yes, and that rule is of the two together.

import type { BotAudience, BotCard, BotGrants } from "../../api-objects/bot.js";
import { NOBODY, type Principal } from "../../auth/principal.js";
import { idem } from "../../durable/idempotency.js";
import type { Refusal, Reply } from "../../durable/rpc-reply.js";
import type { Sql } from "../../durable/sql.js";
import type { BotGrant, BotGrantChange, EntryRefused, GrantsAfter } from "../computer/contract.js";
import type { GiveRefusal } from "../../edge/bot-grants.js";
import { ownerChanged } from "./asks.js";
import { admissionChanged, audienceOfBot, isPublished, needsAdmin, stateOf } from "./bot-state.js";
import { grantsChanged } from "./bot-feed.js";
import type { GrantWrite } from "./contract.js";
import { idemKey } from "./feed.js";
import { iso } from "./iso.js";
import { IDEM_TTL_MS } from "./limits.js";
import { nameOfMember, readSession, type SessionRec } from "./records.js";
import { ACCESS_PEOPLE_MAX, MEMBER_ID, refusal } from "./sessions.js";
import type { Tx } from "./tx.js";

const notPublished = (): Refusal => refusal("refused", 409, "Only a published bot has a list of what it can use: a private one uses what its owner does.", { reason: "not_published" });
export const ownerCannotGive = (): Refusal => refusal("forbidden", 403, "Only an organization admin can let a bot for everyone use a connection.", { reason: "owner_cannot_give" });

export const REFUSED: Record<EntryRefused["refused"], () => Refusal> = {
  not_found: () => refusal("not_found", 404, "You have no such connection, or the organization's GitHub App does not reach the repository."),
  not_connected: () => refusal("refused", 409, "The connection is not connected, or not one a bot can use.", { reason: "not_connected" }),
  no_approved_tools: () => refusal("refused", 409, "None of the connection's tools is approved now. Approve some first.", { reason: "no_approved_tools" }),
  tool_not_approved: () => refusal("refused", 409, "A tool has changed, or is not there any more. Read the connector's tools again and approve them as they are.", { reason: "tool_not_approved" }),
  no_tools: () => refusal("invalid_request", 400, "tools is for a connector: this connection is used as a whole.", { field: "tools" }),
  limit_reached: () => refusal("refused", 409, "The bot has as many secrets as a bot can have. Take one away first.", { reason: "limit_reached" }),
  name_not_allowed: () => refusal("invalid_request", 400, "No secret of a bot can have this name.", { field: "id" }),
  same_account: () => refusal("refused", 409, "Another connection in grants is to the same account, and a bot has one of them. Leave one out.", { reason: "same_account" }),
};

export const COMMITS_LOST = "Commits the bot has not pushed to this repository will be lost.";
export const TOKEN_OUT = "GitHub did not confirm that the bot's token for this repository has ended. It may work until it expires, within an hour.";

/** What `bot`'s owner reads and what a write answers. */
export const grantsView = (bot: SessionRec, grants: BotGrant[], rev = bot.grants_rev): BotGrants => ({ grants: grants.map((g) => ({ ...g, addedBy: bot.owner })), rev });

/** Whether `bot`, which the caller owns, is one that has a list. */
export const listed = (bot: SessionRec): SessionRec | Refusal => (isPublished(bot) ? bot : notPublished());

/** Where the answer to a write is kept: beside those of the bot's other writes. */
const storedAs = (p: Principal, key: string | undefined): string | null => (key === undefined ? null : idemKey(p, `bots:${key}`));

/** Before a write reaches its store: the answer it had, or why it may not be made; null to go on. */
export function beforeWrite(sql: Sql, p: Principal, bot: SessionRec, w: GrantWrite, key: string | undefined, hash: string): Reply<BotGrants & { replayed: boolean }> | null {
  const stored = storedAs(p, key);
  const first = stored === null ? null : idem.get(sql, stored, hash);
  if (first && "conflict" in first) return refusal("idempotency_conflict", 409, "This Idempotency-Key was used for another request.");
  if (first) return { ...(first.result as { ok: true } & BotGrants), replayed: true };
  if (w.rev !== undefined && w.rev !== bot.grants_rev) return refusal("conflict", 409, "What the bot can use, or who can talk to it, has changed since you read it.", { reason: "rev_moved", rev: bot.grants_rev });
  if (w.op === "put" && w.kind === "connection" && needsAdmin(sql, bot)) return ownerCannotGive();
  // Finishing its publishing sets what it has anew, and that takes no secrets: one given now would be lost unsaid.
  if (w.op === "put" && w.kind === "secret" && bot.opened_at === null) return refusal("refused", 409, "The bot is not open yet. Finish publishing it first.", { reason: "bot_closed" });
  return null;
}

/** A write its store has answered. */
export function afterWrite(tx: Tx, p: Principal, w: GrantWrite, out: GrantsAfter | { refused: GiveRefusal }, key: string | undefined, hash: string): Reply<BotGrants & { replayed: boolean }> {
  if ("refused" in out) return REFUSED[out.refused]();
  const bot = readSession(tx.sql, w.bot)!;
  const rev = changed(tx, bot, out.changes);
  ownerChanged(tx, p, bot, w, out.changes.length > 0);
  const notice = [...(w.op === "delete" && w.kind === "repository" ? [COMMITS_LOST] : []), ...(out.tokenOut ? [TOKEN_OUT] : [])].join(" ");
  const answer = { ok: true as const, ...grantsView(bot, out.grants, rev), ...(notice ? { notice } : {}) };
  const stored = storedAs(p, key);
  if (stored !== null) idem.put(tx.sql, stored, hash, answer, IDEM_TTL_MS);
  return { ...answer, replayed: false };
}

/** The list has changed so: a new `rev`, and an event for each. Its `rev` now. */
export function changed(tx: Tx, bot: SessionRec, changes: BotGrantChange[]): number {
  if (changes.length === 0) return bot.grants_rev;
  const rev = moved(tx, bot);
  grantsChanged(tx, bot, rev, changes);
  return rev;
}

const moved = (tx: Tx, bot: SessionRec): number => tx.sql.exec<{ rev: number }>("UPDATE session SET grants_rev = grants_rev + 1 WHERE id = ? RETURNING grants_rev AS rev", bot.id)[0]!.rev;

export const BAD_AUDIENCE = (): Refusal => refusal("invalid_request", 400, `audience is "org", or {people} with at most ${ACCESS_PEOPLE_MAX} member ids.`, { field: "audience" });

/** An audience a client sent, each member once; null when it is none. */
export function audienceIn(raw: unknown): BotAudience | null {
  if (raw === "org") return "org";
  const people = raw && typeof raw === "object" && Object.keys(raw).length === 1 ? (raw as { people?: unknown }).people : null;
  if (!Array.isArray(people) || people.length > ACCESS_PEOPLE_MAX) return null;
  // The member every key without a person counts as is nobody in particular.
  if (!people.every((m): m is string => typeof m === "string" && MEMBER_ID.test(m) && m !== NOBODY)) return null;
  return { people: [...new Set(people)].sort() };
}

/** Those `raw` lets in who are to be members: not the owner, nor one `now` has already, who may have left since. */
export function letIn(raw: unknown, owner: string, now: BotAudience | null): string[] {
  const audience = audienceIn(raw);
  if (audience === null || audience === "org") return [];
  const had = new Set([owner, ...(now === null || now === "org" ? [] : now.people)]);
  return audience.people.filter((m) => !had.has(m));
}

/** `id`: as the caller sent it. */
export const noMember = (id: string): Refusal => refusal("invalid_request", 400, `${id} is not a member of this organization.`, { field: "audience", reason: "unknown_member" });

/**
 * Who may talk to `bot` from here on. `connected`: whether it can use a connection, as the Computer said in this turn.
 * Someone left out reads what was said to them and by them, and says no more.
 */
export function changeAudience(tx: Tx, bot: SessionRec, raw: unknown, connected: boolean): Refusal | null {
  if (!isPublished(bot)) return refusal("refused", 409, "A private bot is its owner's alone. Publish it for others to talk to it.", { reason: "not_published" });
  const audience = audienceIn(raw);
  if (!audience) return BAD_AUDIENCE();
  const next = { ...bot, bot_audience: JSON.stringify(audience) };
  if (next.bot_audience === JSON.stringify(audienceOfBot(bot))) return null;
  if (connected && needsAdmin(tx.sql, next)) return ownerCannotGive();
  tx.sql.exec("UPDATE session SET bot_audience = ? WHERE id = ?", next.bot_audience, bot.id);
  moved(tx, bot);
  admissionChanged(tx, readSession(tx.sql, bot.id)!);
  return null;
}

/** The entries by name, two accounts at one service as one: it can be used while either can. */
function namesOf(grants: BotGrant[]): BotCard["canUse"] {
  const lines = new Map<string, BotCard["canUse"][number]>();
  for (const { kind, name, rights, available } of grants) {
    const same = lines.get(`${kind}:${name}`);
    if (same) same.available ||= available;
    else lines.set(`${kind}:${name}`, { kind, label: name, rights, available });
  }
  return [...lines.values()];
}

/** What anyone a published bot talks to may know of it: who made it, what it can use by name, and who reads what they say. */
export function cardOf(sql: Sql, bot: SessionRec, name: string | null, summary: string | null, grants: BotGrant[], slack: BotCard["slack"]): BotCard {
  const maker = bot.owner_name ?? nameOfMember(sql, bot.owner);
  return {
    id: bot.id,
    name,
    summary,
    state: stateOf(sql, bot),
    maker: { id: bot.owner, name: maker },
    canUse: namesOf(grants),
    notice: `${maker ?? "Its maker"} can read this chat. ${name ?? "The bot"} may use what you say with anyone it talks to.`,
    slack,
    createdAt: iso(bot.created_at),
    endedAt: bot.done_at === null ? null : iso(bot.done_at),
  };
}
