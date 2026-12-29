// A published bot asking its owner for what it lacks (design 031 5): a need on the bot's own thread that carries one entry
// of what the bot can use, and what the owner's answer does.
//
// Invariants:
// - the entry is fixed when it is asked for (`need.proposal`): which account, which rights, for which audience. Nothing
//   changes it: an audience that changed makes the ask stale, and a yes to it adds nothing;
// - what the entry is comes from the edge (http/api/bot-ask.ts), which looked it up. An agent says only what it needs;
// - one open ask per bot and entry: a second session that lacks the same joins it (`bot_ask`), and hears the answer too;
// - only the bot's owner answers, signed in, by a choice they press. Words never give a bot anything;
// - the need closes and the entry is owed in one transaction. The entry's store is asked until it answers, and only then
//   is anyone told that the bot has it;
// - these needs are the platform's (`IS_PLATFORM_NEED`): no message answers one, and no agent withdraws one.

import type { BotProposal } from "../../api-objects/bot.js";
import { byOf, type Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { crockfordId } from "../../ids/crockford.js";
import { closedOf } from "./bot-state.js";
import type { Reply } from "../../durable/rpc-reply.js";
import type { AskFacts, AskStart } from "./contract.js";
import { applied, refuse, refuseKeeping, type MutationOutcome, type MutationRefusal } from "./mutations/outcome.js";
import { addNeed, addNote, closeNeed, notice, readNeed, settle, type NeedRec } from "./needs.js";
import { parse } from "./parse-json.js";
import { nameOfMember, readSession, type SessionRec } from "./records.js";
import { adminsOf } from "./sessions.js";
import type { Tx } from "./tx.js";
import { isOwnSession } from "./who-may.js";

export type AskKind = "connection" | "secret";
/** The place of yes in an ask's options; the other is no. */
const YES = 0;
export const NO = 1;

export const proposalOf = (need: Pick<NeedRec, "proposal">): BotProposal | null => parse<BotProposal | null>(need.proposal, null);

const titleOf = (bot: SessionRec): string => bot.title ?? "this bot";
const ownerName = (sql: Sql, bot: SessionRec): string | null => bot.owner_name ?? nameOfMember(sql, bot.owner);

/** The published bot a session may ask for, or why it may not: its own agent asks, and of one kind of entry nobody can give yet. */
function asking(sql: Sql, p: Principal, sid: unknown, kind: unknown): { s: SessionRec; bot: SessionRec } | MutationRefusal {
  const s = typeof sid === "string" ? readSession(sql, sid) : null;
  if (!s || !isOwnSession(p, s.id)) return refuse("not_found");
  if (s.subject === null) return refuse("refused", "not_published");
  const closed = closedOf(sql, s);
  if (closed) return refuse("refused", closed);
  if (kind === "secret") return refuse("refused", "no_secrets");
  const bot = readSession(sql, s.subject.slice("bot:".length))!;
  // What a grant to everyone needs an admin for, a bot everyone talks to does too (design 031 3.1).
  if (needsAdmin(sql, bot)) return refuse("refused", "owner_cannot_give");
  return { s, bot };
}

const needsAdmin = (sql: Sql, bot: SessionRec): boolean => parse<unknown>(bot.bot_audience, null) === "org" && !adminsOf(sql).includes(bot.owner);

/** Before the edge looks the entry up: whose it would be, and which connections the bot it was made from has used. */
export function askStart(sql: Sql, p: Principal, sid: string, kind: AskKind): Reply<AskStart> {
  const found = asking(sql, p, sid, kind);
  if ("ok" in found) return found;
  const { bot } = found;
  const used = sql.exec<{ id: string }>("SELECT id FROM bot_use WHERE bot = ? AND kind = 'connection' ORDER BY last_at DESC, id", bot.published_from).map((r) => r.id);
  return { ok: true, bot: bot.id, machine: bot.machine!, owner: bot.owner, ownerName: ownerName(sql, bot), used };
}

const question = (bot: SessionRec, e: Pick<BotProposal, "kind" | "label">): { what: string; options: { label: string }[] } => {
  const verb = e.kind === "repository" ? "read" : "use";
  return { what: `Let ${titleOf(bot)} ${verb} ${e.label}?`.slice(0, 500), options: [{ label: `Yes, it can ${verb} it` }, { label: "No" }] };
};

/** `grant.ask`: the need on the bot, or the open one for the same entry, with this session among those that asked. */
export function ask(tx: Tx, p: Principal, args: { sid: unknown; kind: unknown; reason: string }, entry: AskFacts | undefined): MutationOutcome {
  const found = asking(tx.sql, p, args.sid, args.kind);
  if ("ok" in found) return found;
  const { s, bot } = found;
  if (!entry) return refuse("invalid_request", "id");
  const audience = bot.bot_audience!;
  const earlier = tx.sql.exec<NeedRec>("SELECT * FROM need WHERE session_id = ? AND json_extract(proposal, '$.kind') = ? AND json_extract(proposal, '$.id') = ? ORDER BY created_at DESC, id", bot.id, entry.kind, entry.id);
  const current = earlier.filter((n) => sameAudience(n, bot));
  const reply = (needId: string) => applied({ needId, label: entry.label, owner: ownerName(tx.sql, bot) });
  // Told no, it does not ask that person again; for another session, or another audience, it is a new question.
  if (current.some((n) => n.state === "answered" && saidNo(n) && askers(tx.sql, n.id).includes(s.id))) return refuse("refused", "declined");
  const open = current.find((n) => n.state === "open");
  if (open) {
    asked(tx, open.id, s.id, entry.ownerUserId);
    return reply(open.id);
  }
  // Asked before the audience changed: it says what is no longer so, and this ask is in its place.
  for (const n of earlier) if (n.state === "open") lapse(tx, bot, n);
  const { kind, id, label, rights } = entry;
  const proposal: BotProposal = { kind, id, label, rights, audience: JSON.parse(audience), asked: { sessionId: s.id, reason: args.reason, at: new Date(tx.now).toISOString() } };
  const needId = addNeed(tx, { sessionId: bot.id, ...question(bot, entry), recommend: null, holds: null, audience: bot.audience, proposal });
  asked(tx, needId, s.id, entry.ownerUserId);
  tx.occurFor("thread.attention", bot, byOf(p));
  return reply(needId);
}

const saidNo = (n: NeedRec): boolean => parse<{ option?: number }>(n.answer, {}).option !== YES;
const sameAudience = (n: NeedRec, bot: SessionRec): boolean => JSON.stringify(proposalOf(n)!.audience) === JSON.stringify(parse<unknown>(bot.bot_audience, null));
const askers = (sql: Sql, needId: string): string[] => sql.exec<{ session_id: string }>("SELECT session_id FROM bot_ask WHERE need_id = ? ORDER BY at, session_id", needId).map((r) => r.session_id);

function asked(tx: Tx, needId: string, sessionId: string, ownerUserId: string): void {
  tx.sql.exec("INSERT INTO bot_ask (need_id, session_id, owner_user, at) VALUES (?, ?, ?, ?) ON CONFLICT (need_id, session_id) DO NOTHING", needId, sessionId, ownerUserId, tx.now);
}

/** Tell every session that asked, where it still takes a message. Each goes on by itself, and answers its own person. */
function tell(tx: Tx, needId: string, lines: readonly string[]): void {
  for (const sid of askers(tx.sql, needId)) {
    const s = readSession(tx.sql, sid);
    if (!s || s.done_at !== null || closedOf(tx.sql, s) !== null) continue;
    tx.accept(sid, { id: crockfordId("tn", 12), kind: "turn", body: { input: notice(lines), ifBusy: "queue" }, cause: "platform:reply" });
  }
}

/** An ask whose audience has changed since: over, and nothing was added. */
function lapse(tx: Tx, bot: SessionRec, need: NeedRec): void {
  if (!closeNeed(tx, need, "void", "platform")) return;
  settle(tx, bot.id);
  tell(tx, need.id, [`You asked for ${proposalOf(need)!.label}. Who can talk to this bot changed before its owner answered, so nothing was added.`, "If you still need it, ask again with request_connection."]);
}

/**
 * The owner's answer to an ask, by the choice they pressed. `words`: what they typed, which gives nothing and is refused,
 * so that they learn it rather than wait for an answer the bot never had.
 */
export function answerAsk(tx: Tx, p: Principal, need: NeedRec, bot: SessionRec, option: number | null, words: string | null): MutationOutcome {
  if (p.kind !== "member" || p.subject !== bot.owner) return refuse("forbidden", "owner_only");
  if (need.state !== "open") return refuse("refused", "not_open", { state: need.state });
  if (option === null || words !== null) return refuse("refused", "press_a_choice");
  if (option !== YES && option !== NO) return refuse("invalid_request", "option");
  if (!sameAudience(need, bot)) return refuseKeeping("refused", "stale", {}, (t) => lapse(t, bot, need));
  const { kind, label } = proposalOf(need)!;
  if (option === YES && kind === "connection" && needsAdmin(tx.sql, bot)) return refuse("refused", "owner_cannot_give");
  closeNeed(tx, need, "answered", byOf(p), { option, via: "choice" });
  settle(tx, bot.id);
  if (option === YES) tx.owe({ group: `ask:${need.id}`, call: GIVE_CALL, body: { needId: need.id } });
  else tell(tx, need.id, [`This bot's owner said no to ${label}, which you asked for.`, "Tell the person here in one line that you cannot reach it, and do not ask for it again."]);
  return applied();
}

/** The owed call that puts an entry the owner said yes to in its store. */
export const GIVE_CALL = "Account.give";

/** What to write for a yes; null when the bot has ended since, and nothing is to be given. */
export function toGive(sql: Sql, needId: string): { connectionId: string; ownerUserId: string; bot: string; grantedBy: string } | null {
  const need = readNeed(sql, needId);
  const bot = need && readSession(sql, need.session_id);
  const by = sql.exec<{ owner_user: string }>("SELECT owner_user FROM bot_ask WHERE need_id = ? ORDER BY at, session_id LIMIT 1", needId)[0];
  if (!need || !bot || bot.done_at !== null || !by) return null;
  return { connectionId: proposalOf(need)!.id, ownerUserId: by.owner_user, bot: bot.id, grantedBy: bot.owner };
}

/** The entry's store has answered: `given`, or it can no longer be. */
export function gave(tx: Tx, needId: string, given: boolean): void {
  const need = readNeed(tx.sql, needId);
  const bot = need && readSession(tx.sql, need.session_id);
  if (!need || !bot) return;
  const { label } = proposalOf(need)!;
  if (given) return tell(tx, needId, [`This bot can now use ${label}: its owner said yes.`, "Go on with what needed it, and answer the person here."]);
  addNote(tx, { sessionId: bot.id, what: `${titleOf(bot)} was not given ${label}: it is no longer a connection of yours that can be given.`, resultId: null, audience: bot.audience });
  tell(tx, needId, [`${label} could not be given to this bot: its owner's connection is gone.`, "Tell the person here in one line that you cannot reach it."]);
}
