// A published bot asking its owner for what it lacks (design 031 5): a need on the bot's own thread that carries one entry
// of what the bot can use, and what the owner's answer does.
//
// Invariants:
// - the entry is fixed when it is asked for (`need.proposal`): which account, which rights, a connector's tools as they
//   were approved then, for which audience. Nothing changes it: an audience that changed makes the ask stale, and a yes to it adds nothing;
// - a yes gives no tool the owner was not shown: the question names each one it gives, whole, and those too many to show
//   are left out of the entry (`shown`);
// - what the entry is comes from the edge (http/api/bot-ask.ts), which looked it up. An agent says only what it needs;
// - whoever talks to the bot reads what its sessions are told, so they are told the service's or the repository's name
//   (`called`) and never the owner's account, nor that there is none to give: that is a note to the owner, and the same reply;
// - a no is to the bot, whichever session asks, for as long as who can talk to it is the same and its owner has not
//   changed that entry themselves (`ownerChanged`). It holds while `bot_ask` has rows of it;
// - one open ask per bot and entry: a second session that lacks the same joins it (`bot_ask`), and hears the answer too;
// - only the bot's owner answers, signed in, by a choice they press. Words never give a bot anything;
// - a yes to a secret is its value, which its owner puts on the bot's list (`ownerChanged`): no need, answer or message
//   has one, and pressing yes alone gives nothing;
// - the need closes and the entry is owed in one transaction. The entry's store is asked until it answers, and only then
//   is anyone told that the bot has it;
// - these needs are the platform's (`IS_PLATFORM_NEED`): no message answers one, and no agent withdraws one.

import type { BotProposal, GrantKind } from "../../api-objects/bot.js";
import { byOf, type Principal } from "../../auth/principal.js";
import { owed } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { crockfordId } from "../../ids/crockford.js";
import { closedOf, needsAdmin } from "./bot-state.js";
import type { Reply } from "../../durable/rpc-reply.js";
import type { AskFacts, AskStart } from "./contract.js";
import { applied, refuse, refuseKeeping, type MutationOutcome, type MutationRefusal } from "./mutations/outcome.js";
import { addNeed, addNote, closeNeed, notice, readNeed, settle, type NeedRec } from "./needs.js";
import { parse } from "./parse-json.js";
import { nameOfMember, readSession, type SessionRec } from "./records.js";
import type { Tx } from "./tx.js";
import { isOwnSession } from "./who-may.js";

/** The place of yes in an ask's options; the other is no. */
const YES = 0;
export const NO = 1;

export const proposalOf = (need: Pick<NeedRec, "proposal">): BotProposal | null => parse<BotProposal | null>(need.proposal, null);

const titleOf = (bot: SessionRec): string => bot.title ?? "this bot";
const ownerName = (sql: Sql, bot: SessionRec): string | null => bot.owner_name ?? nameOfMember(sql, bot.owner);

/** The published bot a session may ask for, or why it may not: only its own agent asks. */
function asking(sql: Sql, p: Principal, sid: unknown, kind: unknown): { s: SessionRec; bot: SessionRec } | MutationRefusal {
  const s = typeof sid === "string" ? readSession(sql, sid) : null;
  if (!s || !isOwnSession(p, s.id)) return refuse("not_found");
  if (s.subject === null) return refuse("refused", "not_published");
  const closed = closedOf(sql, s);
  if (closed) return refuse("refused", closed);
  const bot = readSession(sql, s.subject.slice("bot:".length))!;
  if (kind === "connection" && needsAdmin(sql, bot)) return refuse("refused", "owner_cannot_give");
  return { s, bot };
}

/** Before the edge looks the entry up: whose it would be, and which connections the bot it was made from has used. */
export function askStart(sql: Sql, p: Principal, sid: string, kind: GrantKind): Reply<AskStart> {
  const found = asking(sql, p, sid, kind);
  if ("ok" in found) return found;
  const { bot } = found;
  const used = sql.exec<{ id: string }>("SELECT id FROM bot_use WHERE bot = ? AND kind = 'connection' ORDER BY last_at DESC, id", bot.published_from).map((r) => r.id);
  return { ok: true, bot: bot.id, machine: bot.machine!, owner: bot.owner, used };
}

/** An entry's name for a session: a connector's, which any member chose, stands in quotes (`plainName`). */
const called = (kind: GrantKind, name: string, connector: boolean): string => (kind === "secret" ? `the secret ${name}` : connector ? `"${name}"` : name);
const calledIn = (e: BotProposal): string => called(e.kind, e.name, e.tools !== undefined);

/** How many characters of tools' names one question holds: some hundred names, which a person can still go through. */
const TOOLS_SHOWN = 3_000;
type Tools = Pick<BotProposal, "tools" | "toolsLeftOut">;

/** As many of a connector's tools as one question can name whole, in the order its server lists them. A name is one word (`isToolName`). */
function shown(tools: NonNullable<BotProposal["tools"]>): Tools {
  let room = TOOLS_SHOWN;
  const cut = tools.findIndex((t) => (room -= t.name.length + 2) < 0);
  return cut < 0 ? { tools } : { tools: tools.slice(0, cut), toolsLeftOut: tools.length - cut };
}

/** " with 2 tools: read, search", for the owner: exactly what a yes gives. */
function withTools({ tools, toolsLeftOut }: Tools): string {
  if (!tools) return "";
  const names = tools.map((t) => t.name).join(", ");
  return toolsLeftOut ? ` with the first ${tools.length} of the ${tools.length + toolsLeftOut} tools you approved: ${names}` : ` with ${tools.length} tool${tools.length === 1 ? "" : "s"}: ${names}`;
}

type Entry = Pick<BotProposal, "kind" | "rights">;
const writes = (e: Entry): boolean => e.kind === "repository" && e.rights === "write";
const verbOf = (e: Entry): string => (writes(e) ? "write to" : e.kind === "repository" ? "read" : "use");

/**
 * A write is bounded only by the repository: whoever talks to the bot can bring it to push, and what it pushed is run by
 * others. A secret is not bounded at all: whoever talks to the bot can bring it to say the value.
 */
const question = (bot: SessionRec, e: Entry & Pick<BotProposal, "label" | "file"> & Tools): { what: string; options: { label: string }[] } => {
  const verb = verbOf(e);
  if (writes(e)) {
    const words = (label: string) => `Let ${titleOf(bot).slice(0, 60)} push to ${label}, and open, approve and merge pull requests there, as far as its branch rules allow? Anyone who can talk to it can ask it to. Its approval counts as a review: where one is enough, they can have it merge their own pull request. What it pushes runs that repository's CI with its secrets, and a person's thread may run it later.`;
    // A need holds 500 characters. A long name gives way, never the warning; the proposal has the name whole.
    const room = 500 - words("").length;
    return {
      what: words(e.label.length > room ? `${e.label.slice(0, room - 1)}…` : e.label),
      options: [{ label: "Yes, it can write to it" }, { label: "No" }],
    };
  }
  if (e.kind === "secret")
    return {
      what: `${titleOf(bot).slice(0, 80)} asks you for the secret ${e.label}${e.file ? ", as a file" : ""}. Anyone who can talk to it can get the value out of it, so give it one made for this bot, which reaches no more than it needs.`,
      options: [{ label: "Give it a value" }, { label: "No" }],
    };
  return { what: `Let ${titleOf(bot)} ${verb} ${e.label}${withTools(e)}?`, options: [{ label: `Yes, it can ${verb} it` }, { label: "No" }] };
};

/** `grant.ask`: the need on the bot, or the open one for the same entry, with this session among those that asked. */
export function ask(tx: Tx, p: Principal, args: { sid: unknown; kind: unknown; reason: string }, asks: AskFacts | undefined): MutationOutcome {
  const found = asking(tx.sql, p, args.sid, args.kind);
  if ("ok" in found) return found;
  const { s, bot } = found;
  if (!asks) return refuse("invalid_request", "id");
  const { kind, name, connector = false, entry } = asks;
  const reply = applied({ label: called(kind, name, connector), owner: ownerName(tx.sql, bot) });
  if (!entry) {
    noneToGive(tx, bot, asks);
    return reply;
  }
  const audience = bot.bot_audience!;
  const all = asksFor(tx.sql, bot, { kind, id: entry.id });
  // A no to reading a repository is one to writing to it too, and not the other way.
  const covers = (n: NeedRec) => !writes(proposalOf(n)!) || writes({ kind, rights: entry.rights });
  if (all.some((n) => n.state === "answered" && sameAudience(n, bot) && covers(n) && saidNo(n) && askers(tx.sql, n.id).length > 0)) return refuse("refused", "declined");
  const earlier = all.filter((n) => proposalOf(n)!.rights === entry.rights);
  const current = earlier.filter((n) => sameAudience(n, bot));
  // Open, or said yes to and on its way to the entry's store: this session hears of it with the others.
  const waiting = current.find((n) => n.state === "open" || (n.state === "answered" && owed.pending(tx.sql, giveGroup(n.id))));
  if (waiting) {
    asked(tx, waiting.id, s.id);
    return reply;
  }
  if (kind === "secret" && secretsAskedToday(tx, bot) >= SECRETS_A_DAY) return refuse("refused", "too_many_asks");
  // Asked before the audience changed: it says what is no longer so, and this ask is in its place.
  for (const n of earlier) if (n.state === "open") lapse(tx, bot, n);
  const { id, label, rights, tools, file } = entry;
  const proposal: BotProposal = { kind, id, name, label, rights, ...(tools ? shown(tools) : {}), ...(file ? { file } : {}), audience: JSON.parse(audience), asked: { sessionId: s.id, reason: args.reason, at: new Date(tx.now).toISOString() } };
  const needId = addNeed(tx, { sessionId: bot.id, ...question(bot, proposal), recommend: null, holds: null, proposal });
  asked(tx, needId, s.id);
  tx.owe({ group: `ask-slack:${needId}`, call: "Slack.askOwner", body: { sessionId: bot.id, needId } });
  tx.occurFor("thread.attention", bot, byOf(p));
  return reply;
}

/** Any name can be asked for here too, and each is a question to the owner. */
const SECRETS_A_DAY = 5;
const secretsAskedToday = (tx: Tx, bot: SessionRec): number =>
  tx.sql.exec("SELECT 1 FROM need WHERE session_id = ? AND json_extract(proposal, '$.kind') = 'secret' AND created_at > ?", bot.id, tx.now - 86_400_000).length;

/** Every ask of `bot` for one entry, whichever rights it asked for, the latest first. */
const asksFor = (sql: Sql, bot: SessionRec, e: { kind: GrantKind; id: string }): NeedRec[] =>
  sql.exec<NeedRec>("SELECT * FROM need WHERE session_id = ? AND json_extract(proposal, '$.kind') = ? AND json_extract(proposal, '$.id') = ? ORDER BY created_at DESC, id", bot.id, e.kind, e.id);

const UNREACHED = "the organization's GitHub App does not reach it";
/** Any name can be asked for, so a bot's owner hears of so many repositories in a day and no more. */
const UNREACHED_A_DAY = 5;

/** There is nothing of the kind to give: the owner is told once, and there is nothing to say yes to. */
function noneToGive(tx: Tx, bot: SessionRec, { kind, name, connector }: AskFacts): void {
  const repository = kind === "repository";
  const what = repository
    ? `${titleOf(bot)} asked for ${name}, and ${UNREACHED}. Once it does, the bot can ask you for it.`
    : connector
      ? `${titleOf(bot)} asked to use ${called(kind, name, true)}, and you have no connection to it with an approved tool to give it. Connect one and approve its tools, and it can ask you for it.`
      : `${titleOf(bot)} asked to use ${name}, and you have no ${name} connection to give it. Connect one, and it can ask you for it.`;
  if (repository && tx.sql.exec("SELECT 1 FROM note WHERE session_id = ? AND instr(what, ?) > 0 AND created_at > ?", bot.id, UNREACHED, tx.now - 86_400_000).length >= UNREACHED_A_DAY) return;
  if (tx.sql.exec("SELECT 1 FROM note WHERE session_id = ? AND what = ?", bot.id, what).length > 0) return;
  addNote(tx, { sessionId: bot.id, what, resultId: null, audience: bot.audience });
}

const saidNo = (n: NeedRec): boolean => parse<{ option?: number }>(n.answer, {}).option !== YES;
const sameAudience = (n: NeedRec, bot: SessionRec): boolean => JSON.stringify(proposalOf(n)!.audience) === JSON.stringify(parse<unknown>(bot.bot_audience, null));
const askers = (sql: Sql, needId: string): string[] => sql.exec<{ session_id: string }>("SELECT session_id FROM bot_ask WHERE need_id = ? ORDER BY at, session_id", needId).map((r) => r.session_id);

function asked(tx: Tx, needId: string, sessionId: string): void {
  tx.sql.exec("INSERT INTO bot_ask (need_id, session_id, at) VALUES (?, ?, ?) ON CONFLICT (need_id, session_id) DO NOTHING", needId, sessionId, tx.now);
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
  tell(tx, need.id, [`You asked to ${verbOf(proposalOf(need)!)} ${calledIn(proposalOf(need)!)}. Who can talk to this bot changed before its owner answered, so nothing was added.`, `If you still need it, ask again with ${proposalOf(need)!.kind === "secret" ? "request_secret" : "request_connection"}.`]);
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
  const entry = proposalOf(need)!;
  const { kind } = entry;
  if (option === YES && kind === "connection" && needsAdmin(tx.sql, bot)) return refuse("refused", "owner_cannot_give");
  if (option === YES && kind === "secret") return refuse("refused", "needs_value");
  closeNeed(tx, need, "answered", byOf(p), { option, via: "choice" });
  settle(tx, bot.id);
  if (option === YES) tx.owe({ group: giveGroup(need.id), call: GIVE_CALL, body: { needId: need.id } });
  else tell(tx, need.id, [`You asked to ${verbOf(entry)} ${calledIn(entry)}. This bot's owner said no.`, "Tell the person here in one line that you cannot, and do not ask for it again."]);
  return applied();
}

/**
 * The bot's owner changed the entry on its list themselves, which is their latest word on it: a no they gave before holds
 * no more once the list has `changed`, and a yes still on its way gives nothing after a removal. Put there, whoever asked
 * for it has it.
 */
export function ownerChanged(tx: Tx, p: Principal, bot: SessionRec, w: { op: "put" | "delete"; kind: GrantKind; id: string; rights?: "write"; secret?: { file: boolean } }, changed: boolean): void {
  for (const need of asksFor(tx.sql, bot, w)) {
    // Given for reading, a bot that asked to write has not what it asked for: that ask stays open.
    const has = w.op === "put" && (w.rights === "write" || !writes(proposalOf(need)!));
    if (need.state === "open" && has) {
      if (!closeNeed(tx, need, "answered", byOf(p), { option: YES, via: "choice" })) continue;
      settle(tx, bot.id);
      if (w.secret) tellSecret(tx, need, w.secret.file);
      else tellGiven(tx, need);
    } else if (changed && need.state === "answered" && saidNo(need)) {
      tx.sql.exec("DELETE FROM bot_ask WHERE need_id = ?", need.id);
    } else if ((w.op === "delete" || !has) && owed.pending(tx.sql, giveGroup(need.id))) {
      owed.drop(tx.sql, { group: giveGroup(need.id) });
      tellNotGiven(tx, need);
    }
  }
}

/** The owed call that puts an entry the owner said yes to in its store. */
export const GIVE_CALL = "Computer.putBotGrant";
const giveGroup = (needId: string): string => `ask:${needId}`;

/** Why a yes gave nothing after all, as its owner reads it. */
const NOT_GIVEN = {
  gone: { connection: "it is no longer a connection of yours that can be given", repository: "the organization's GitHub App does not reach it any more" },
  tools: "one of the tools it asked for has changed since, or is no longer approved. It can ask you again",
  audience: "who can talk to it changed before it was",
  admin: "everyone can talk to it, and only an organization admin can let such a bot use a connection",
  suspended: "it was suspended before it was",
} as const;
export type NotGiven = keyof typeof NOT_GIVEN;

/**
 * What to write for a yes, looked at again when it is written: yes was to the audience of then, by one who could give it
 * to them. `not`: why it is not covered any more. Null when the bot has ended since, and nobody is left to tell, or when
 * its owner has taken the entry away in between.
 */
export function toGive(sql: Sql, needId: string): { bot: SessionRec; entry: BotProposal; not: NotGiven | null } | null {
  const need = readNeed(sql, needId);
  const bot = need && readSession(sql, need.session_id);
  if (!need || !bot || bot.done_at !== null || !owed.pending(sql, giveGroup(needId))) return null;
  const entry = proposalOf(need)!;
  const not = closedOf(sql, bot) !== null ? "suspended" : !sameAudience(need, bot) ? "audience" : entry.kind === "connection" && needsAdmin(sql, bot) ? "admin" : null;
  return { bot, entry, not };
}

const tellGiven = (tx: Tx, need: NeedRec): void =>
  tell(tx, need.id, [`This bot can now ${verbOf(proposalOf(need)!)} ${calledIn(proposalOf(need)!)}: its owner said yes.`, "Go on with what needed it, and answer the person here."]);
/** Sent after the value has gone to its sessions, which have it from their next command on. */
const tellSecret = (tx: Tx, need: NeedRec, file: boolean): void => {
  const { name } = proposalOf(need)!;
  tell(tx, need.id, [`This bot's owner gave it the secret ${name}: ${file ? `$${name} is the path of a file with it` : `it is in $${name}`}, from your next Bash command on. Never print it or say it.`, "Go on with what needed it, and answer the person here."]);
};
const tellNotGiven = (tx: Tx, need: NeedRec): void =>
  tell(tx, need.id, [`${calledIn(proposalOf(need)!)} could not be given to this bot.`, "Tell the person here in one line that you cannot reach it."]);

/** The entry is in its store, or `not`, and why. */
export function gave(tx: Tx, needId: string, not: NotGiven | null): void {
  const need = readNeed(tx.sql, needId);
  const bot = need && readSession(tx.sql, need.session_id);
  if (!need || !bot) return;
  if (not === null) return tellGiven(tx, need);
  const { kind, label } = proposalOf(need)!;
  const because = not === "gone" ? NOT_GIVEN.gone[kind === "repository" ? "repository" : "connection"] : NOT_GIVEN[not];
  addNote(tx, { sessionId: bot.id, what: `${titleOf(bot)} was not given ${label}: ${because}.`, resultId: null, audience: bot.audience });
  tellNotGiven(tx, need);
}
