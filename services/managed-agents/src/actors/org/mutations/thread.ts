// The thread mutations of spec 39, design 026 5.4 and design 028 7: rename, place, done, reopen, keep, bot, ready,
// attention, writers, delete. A row the caller may not see or change is `not_found`.

import { crockfordId } from "../../../ids/crockford.js";
import { byOf, type Principal } from "../../../auth/principal.js";
import { isPerson } from "../audience.js";
import { endedForGood, isPublished } from "../bot-state.js";
import { startCheckIns, thought } from "../check-in.js";
import { parse } from "../parse-json.js";
import { hasLink } from "../links.js";
import { placeRefusal } from "../placement.js";
import { conversationFree, heldAudience, isSelf, personKey, selfOf } from "../conversations.js";
import { chainOf, childrenOf, descendantsOf, isConversation, readSession, threadOfTrack, type SessionRec } from "../records.js";
import { liveSchedules } from "../schedule-rows.js";
import { summaryOf, working } from "../summary.js";
import type { Tx } from "../tx.js";
import { holdsSession, isMember, isOwnSession, ownsSession, reach, seesSession } from "../who-may.js";
import { byFor, isSid, isStr, isTid, optStr } from "./args.js";
import { Changes } from "./changes.js";
import { finishOf, markDone, reopenChain } from "./done.js";
import { removeSession } from "./remove-session.js";
import { applied, refuse, type MutationFn, type MutationOutcome, type MutationRefusal } from "./outcome.js";
import { NEED_OPTIONS_MAX, NEEDS_OPEN_MAX, WORK_DONE_MAX, type MutationName, type NeedOption, type WorkDoneResult } from "./table.js";
import { addNeed, addNote, closeNeeds, openNeeds } from "../needs.js";

type Thread = { s: SessionRec };

/** The thread `sid` names, if `p` may see it. */
export function threadOf(tx: Tx, p: Principal, sid: unknown): Thread | MutationRefusal {
  if (!isSid(sid)) return refuse("invalid_request", "sid");
  const s = readSession(tx.sql, sid);
  if (!s || !seesSession(tx.sql, p, s)) return refuse("not_found");
  return { s };
}

export const isRefusal = (v: unknown): v is MutationRefusal => typeof v === "object" && v !== null && (v as { ok?: unknown }).ok === false;

/** 19.2: "They own the session" for a member; the platform (a rule) always; never an agent. */
export const ownerOnly = (p: Principal, s: SessionRec): boolean => p.kind === "platform" || ownsSession(p, s);

/** The same of what is its holder's: a published bot's conversation is its person's, not its owner's (`holdsSession`). */
export const holderOnly = (tx: Tx, p: Principal, s: SessionRec): boolean => p.kind === "platform" || holdsSession(tx.sql, p, s);

/** 19.2: "It is the agent's own session" (the platform too); never a member. */
export const ownAgent = (p: Principal, s: SessionRec): boolean => p.kind === "platform" || isOwnSession(p, s.id);

// ------------------------------------------------------------------ thread.place

/**
 * `thread.place { sid, parent }` (design 026 5.5): the thread goes under `parent`, or to the top
 * level. An older client's `{ sid, trackId }` names the thread that track became.
 */
const threadPlace: MutationFn = (tx, p, args, edge) => {
  let parent: SessionRec | null = null;
  if ("parent" in args && args.parent !== undefined) {
    if (args.parent !== null && !isSid(args.parent)) return refuse("invalid_request", "parent");
    if (args.parent !== null && !(parent = readSession(tx.sql, args.parent))) return refuse("not_found");
  } else {
    const { trackId } = args;
    if (trackId !== null && !isTid(trackId)) return refuse("invalid_request", "parent");
    if (trackId !== null && !(parent = threadOfTrack(tx.sql, trackId))) return refuse("not_found");
  }
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  const { s } = t;

  if (p.kind === "agent") {
    // It moves itself and what is under it, to under itself or a thread under it, to the top level, or
    // to another top-level thread of the same owner that acts as it does (where it may also start one).
    const into = parent === null || reach(tx.sql, p, parent) === "act" || (parent.parent_session === null && parent.owner === s.owner && parent.subject === s.subject);
    if (reach(tx.sql, p, s) !== "act" || !into) return refuse("not_found");
    if (isPerson(s.placed_by) && (s.parent_session ?? null) !== (parent?.id ?? null)) return refuse("refused", "user_set");
  } else if (p.kind !== "platform") {
    if (!ownsSession(p, s) || (parent && !ownsSession(p, parent))) return refuse("not_found");
  }
  if (parent?.role === "actor" || s.role === "actor") return refuse("not_found");
  const no = placeRefusal(tx.sql, s.id, parent?.id ?? null);
  // A move the copy from tracks carried was offered before there was a cap (proposal.ts).
  if (no && !(no === "too_deep" && edge.carried)) return refuse("refused", no);

  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  ch.set("session", s.id, { parent_session: parent?.id ?? null, placed_by: by, position: tx.now });
  const op = ch.op({ name: "thread.place", args: { sid: s.id, parent: parent?.id ?? null }, sessionId: s.id, audience: s.audience });
  tx.occurFor("thread.placed", s, by);
  return applied({ op });
};

// ------------------------------------------------------------------ done, reopen, keep, bot

/**
 * Whether `p` is an agent and `s` a thread beneath its own, at any depth: its to end (design 026 5.4), but for what `notForAgent`
 * says. Never its own thread; and never a bot's conversation's to end, which speaks for the bot with one person (design 028 5.1).
 */
function agentEnds(tx: Tx, p: Principal, s: SessionRec): boolean {
  const own = p.kind === "agent" && p.session && p.session !== s.id ? readSession(tx.sql, p.session) : null;
  return own !== null && !isConversation(tx.sql, own) && reach(tx.sql, p, s) === "act";
}

/**
 * Why an agent may not end a thread beneath it, looking at it and every open thread under it, as all of them would end: a person
 * started one, put it there or opened it again, or it is another person's; one has a schedule, which would end with it; or one
 * waits on the person or is at work.
 */
function notForAgent(tx: Tx, p: Principal, s: SessionRec): string | null {
  const owner = readSession(tx.sql, p.session!)!.owner;
  const open = [s, ...descendantsOf(tx.sql, s.id)].filter((t) => t.done_at === null);
  if (open.some((t) => t.owner !== owner || isPerson(t.created_by) || isPerson(t.placed_by) || t.brought_back_at !== null)) return "user_set";
  if (open.some((t) => liveSchedules(tx.sql, t.id).length > 0)) return "scheduled";
  if (open.some((t) => t.blocked === 1 || openNeeds(tx.sql, t.id).length > 0)) return "waits_on_them";
  return open.some((t) => working(summaryOf(t))) ? "working" : null;
}

/** Marks `s` Done in `ch`, and every open thread under it that `p` can see. */
function endThread(ch: Changes, p: Principal, s: SessionRec, outcome: string): void {
  const { tx } = ch;
  markDone(ch, s, outcome);
  tx.occurFor("thread.done", s, ch.by);
  for (const under of descendantsOf(tx.sql, s.id)) {
    if (under.done_at !== null) continue;
    // Not a thread the one doing this cannot reach (another member's private thread under a shared
    // one): it stays open, and Undo restores exactly what was closed.
    if (!seesSession(tx.sql, p, under)) continue;
    // What it said of itself when it finished, if it did.
    markDone(ch, under, finishOf(ch, under));
    tx.occurFor("thread.done", under, ch.by);
  }
}

/**
 * `thread.done` (design 026 5.4): the thread and every open thread under it are Done, each one
 * interrupted if it is working, and the open needs and proposals of everything it closed are
 * closed. One op, so Undo restores exactly what this Done closed.
 */
const threadDone: MutationFn = (tx, p, args) => {
  if (!optStr(args.outcome, 500)) return refuse("invalid_request", "outcome");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  const byAgent = agentEnds(tx, p, t.s);
  // It ends with its bot and no other way (design 028 3.4).
  if (isConversation(tx.sql, t.s)) return refuse("refused", "is_conversation");
  if (!ownerOnly(p, t.s) && !byAgent) return refuse("not_found");
  if (t.s.done_at !== null) return applied();
  if (byAgent) {
    if (!isStr(args.outcome, 500)) return refuse("invalid_request", "outcome");
    const no = notForAgent(tx, p, t.s);
    if (no) return refuse("refused", no);
  }
  const ch = new Changes(tx, byFor(p, args));
  endThread(ch, p, t.s, (args.outcome as string | null | undefined) || "done");
  const op = ch.op({ name: "thread.done", args: { sid: t.s.id, outcome: args.outcome ?? null }, sessionId: t.s.id, audience: t.s.audience });
  return applied({ op });
};

/**
 * `work.done { items }`: an agent ends several threads beneath its own as one op, so its person undoes them together. Each is
 * judged as `thread.done` judges it, the deepest first: one named with a thread above it keeps the outcome given for it.
 */
const workDone: MutationFn = (tx, p, args) => {
  const own = p.kind === "agent" && p.session ? readSession(tx.sql, p.session) : null;
  if (!own) return refuse("not_found");
  const { items } = args;
  if (!Array.isArray(items) || items.length === 0 || items.length > WORK_DONE_MAX) return refuse("invalid_request", "items");
  const asked: { sid: string; outcome: string }[] = [];
  for (const i of items as unknown[]) {
    const { sid, outcome } = (i ?? {}) as Record<string, unknown>;
    if (!isSid(sid) || !isStr(outcome, 500)) return refuse("invalid_request", "items");
    asked.push({ sid, outcome });
  }
  const ch = new Changes(tx, byOf(p));
  const end = ({ sid, outcome }: (typeof asked)[number]): WorkDoneResult => {
    // Read anew each time: one before it may have closed it.
    const s = readSession(tx.sql, sid);
    const no = (reason: string): WorkDoneResult => ({ sid, result: "refused", reason });
    if (!s || !agentEnds(tx, p, s)) return no("not_found");
    if (isConversation(tx.sql, s)) return no("is_conversation");
    if (s.done_at !== null) return { sid, result: "already" };
    const reason = notForAgent(tx, p, s);
    if (reason) return no(reason);
    endThread(ch, p, s, outcome);
    return { sid, result: "done" };
  };
  const depth = (sid: string) => {
    const s = readSession(tx.sql, sid);
    return s ? chainOf(tx.sql, s).length : 0;
  };
  const results: WorkDoneResult[] = [];
  for (const { n, item } of asked.map((item, n) => ({ n, item, depth: depth(item.sid) })).sort((a, b) => b.depth - a.depth)) results[n] = end(item);
  const threads = results.filter((r) => r.result === "done").map((r) => r.sid);
  // On no one thread: it is its person's to undo (undo.ts `theirsToUndo`).
  const op = threads.length === 0 ? null : ch.op({ name: "work.done", args: { threads }, audience: `member:${own.owner}` });
  return applied({ op, items: results });
};

/** An agent takes back a Done of its own: of a thread beneath it, where it ended that one and each Done one above it, which open too. */
function agentReopens(tx: Tx, p: Principal, s: SessionRec): MutationOutcome {
  if (isConversation(tx.sql, s)) return refuse("refused", "is_conversation");
  if (s.done_at === null) return applied();
  if (endedForGood(tx.sql, s)) return refuse("refused", "bot_ended");
  const by = byOf(p);
  if (chainOf(tx.sql, s).some((t) => t.done_at !== null && t.done_by !== by)) return refuse("refused", "user_set");
  const ch = new Changes(tx, by);
  reopenChain(ch, s, true);
  return applied({ op: ch.op({ name: "thread.reopen", args: { sid: s.id }, sessionId: s.id, audience: s.audience }) });
}

const threadReopen: MutationFn = (tx, p, args) => {
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (agentEnds(tx, p, t.s)) return agentReopens(tx, p, t.s);
  // Asked of a conversation, it is asked of its bot: it is open with its bot and no other way (design 028 3.4), and so are the bot's others.
  const s = selfOf(tx.sql, t.s) ?? t.s;
  if (!ownerOnly(p, s)) return refuse("not_found");
  if (endedForGood(tx.sql, s)) return refuse("refused", "bot_ended");
  const ch = new Changes(tx, byFor(p, args));
  reopenChain(ch, s);
  if (s.id !== t.s.id) ch.endedAs(readSession(tx.sql, s.id)!);
  const op = ch.op({ name: "thread.reopen", args: { sid: s.id }, sessionId: s.id, audience: s.audience });
  return applied({ op });
};

const threadKeep: MutationFn = (tx, p, args) => {
  if (typeof args.keep !== "boolean") return refuse("invalid_request", "keep");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (!holderOnly(tx, p, t.s)) return refuse("not_found");
  const ch = new Changes(tx, byFor(p, args));
  ch.set("session", t.s.id, args.keep ? { keep: 1, earlier_at: null } : { keep: 0 });
  const op = ch.op({ name: "thread.keep", args: { sid: t.s.id, keep: args.keep }, sessionId: t.s.id, audience: heldAudience(t.s) });
  return applied({ op });
};

/**
 * `thread.bot { sid, bot }` (design 028 7): a top-level thread that does not end, or an ordinary one again;
 * nothing else of it changes. Its owner, its own agent, or the agent that started it, which does not otherwise
 * see a top-level thread. What a person set, either way, no agent changes.
 *
 * The one way a thread becomes a bot or stops being one. `creating`: it is made one as it is created (sessions.ts), which
 * is not an act to undo: no op is recorded, as none was for the create.
 */
export const makeBot = (tx: Tx, p: Principal, args: Record<string, unknown>, creating = false): MutationOutcome => {
  if (!isSid(args.sid)) return refuse("invalid_request", "sid");
  if (typeof args.bot !== "boolean") return refuse("invalid_request", "bot");
  const s = readSession(tx.sql, args.sid);
  const starter = p.kind === "agent" && s?.created_by === `agent:${p.session}`;
  if (!s || s.role === "actor" || !(ownerOnly(p, s) || ownAgent(p, s) || starter)) return refuse("not_found");
  if (isConversation(tx.sql, s)) return refuse("refused", "is_conversation");
  if ((s.bot === 1) === args.bot) return applied();
  // Published is for life (design 031 1).
  if (isPublished(s)) return refuse("refused", "published");
  if (p.kind === "agent" && s.bot_by !== null && isPerson(s.bot_by)) return refuse("refused", "user_set");
  if (args.bot && s.parent_session !== null) return refuse("refused", "not_top");
  // Its place in Slack cannot move to a conversation yet (conversations.ts), and a bot's own thread takes no person's words.
  if (args.bot && s.slack_thread_key !== null) return refuse("refused", "slack_thread");
  // A client made a thread with the id its owner's conversation would have: that thread is not taken for it.
  if (args.bot && !conversationFree(tx.sql, s, personKey(s.owner))) return refuse("refused", "conversation_taken");
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  if (args.bot) startCheckIns(tx, s.id);
  // Becoming one gives it its owner's conversation, and those it had the last time (changes.ts, `becomeBot`). They are not
  // rows of the op, but for whether each is ended: an Undo leaves them beneath it, threads with a key, as un-making it does.
  ch.set("session", s.id, { bot: args.bot ? 1 : 0, bot_by: by, ...(args.bot && s.done_at === null ? { earlier_at: null } : {}) });
  // It said it had finished, before it was one that does not.
  if (args.bot) {
    for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM proposal WHERE target = ? AND kind = 'done' AND state = 'open' AND by = ?", s.id, `agent:${s.id}`)) ch.set("proposal", r.id, { state: "void" });
  }
  if (creating) return applied();
  const op = ch.op({ name: "thread.bot", args: { sid: s.id, bot: args.bot }, sessionId: s.id, audience: s.audience });
  // Its person pressed a button in a conversation it already had: nothing else would start a turn in it as the bot it now is.
  if (args.bot && isPerson(by) && s.done_at === null && summaryOf(s).lastTurn !== null) {
    tx.accept(s.id, { id: crockfordId("tn", 12), kind: "turn", body: { input: thought("The person just made this thread a bot."), ifBusy: "queue" }, cause: "platform:made-bot" });
  }
  return applied({ op });
};
const threadBot: MutationFn = (tx, p, args) => makeBot(tx, p, args as Record<string, unknown>);

// ------------------------------------------------------------------ ready, attention (the agent's own)

const threadReady: MutationFn = (tx, p, args) => {
  if (!isStr(args.what, 500)) return refuse("invalid_request", "what");
  if (args.resultId !== undefined && args.resultId !== null && !isStr(args.resultId, 100)) return refuse("invalid_request", "resultId");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (!ownAgent(p, t.s)) return refuse("not_found");
  const resultId = (args.resultId as string | null | undefined) ?? null;
  if (resultId !== null && tx.sql.exec("SELECT 1 FROM result WHERE id = ? AND session_id = ?", resultId, t.s.id).length === 0) return refuse("not_found", "result");
  const noteId = addNote(tx, { sessionId: t.s.id, what: args.what, resultId, audience: heldAudience(t.s) });
  tx.occurFor("thread.ready", { id: t.s.id, audience: heldAudience(t.s) }, byFor(p, args));
  return applied({ noteId });
};

/** A need's options as stored: at most NEED_OPTIONS_MAX, each a label and optionally what it leads to. Null when malformed, or a label holds a link to a thread. */
function optionsOf(v: unknown): NeedOption[] | null {
  if (!Array.isArray(v) || v.length > NEED_OPTIONS_MAX) return null;
  const out: NeedOption[] = [];
  for (const o of v) {
    if (typeof o !== "object" || o === null) return null;
    const { label, then } = o as { label?: unknown; then?: unknown };
    // Pressed, the label is the person's message: a link in it would be theirs (links.ts).
    if (!isStr(label, 200) || !optStr(then, 500) || hasLink(label)) return null;
    out.push({ label, ...(typeof then === "string" && then !== "" ? { then } : {}) });
  }
  return out;
}

/** Those the need asks hear of it. */
const attention = (tx: Tx, s: SessionRec, by: string): boolean => tx.occurFor("thread.attention", { id: s.id, audience: heldAudience(s) }, by);

/**
 * `thread.attention` (design 026 5.2): opens a need, or with `what: null` withdraws every open need
 * of the thread (what a runner from before needs means by it). The same question asked again while
 * it is open is that need, not a second one.
 *
 * A runner from before needs sets one line of attention and sets it again to change it: its call has
 * no anchor headers and no options. Such a call from a thread that has an open need raised the same
 * way (the newest of them) changes that need's words, so a thread it runs holds one such need, never
 * the cap's five.
 */
const threadAttention: MutationFn = (tx, p, args, edge) => {
  const what = args.what;
  if (what !== null && !isStr(what, 500)) return refuse("invalid_request", "what");
  const options = args.options === undefined || args.options === null ? [] : optionsOf(args.options);
  if (options === null) return refuse("invalid_request", "options");
  const recommend = args.recommend ?? null;
  if (recommend !== null && !(Number.isInteger(recommend) && (recommend as number) >= 0 && (recommend as number) < options.length)) return refuse("invalid_request", "recommend");
  if (!optStr(args.holds, 500)) return refuse("invalid_request", "holds");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (!ownAgent(p, t.s)) return refuse("not_found");
  const by = byFor(p, args);
  // The person is in a conversation, not here: it tells that conversation, which asks them (design 028 5.1).
  if (what !== null && isSelf(t.s)) return refuse("refused", "bot_no_need");
  if (what === null) {
    closeNeeds(tx, t.s.id, "withdrawn", by);
    return applied();
  }
  const open = openNeeds(tx.sql, t.s.id);
  const same = open.find((n) => n.what === what);
  if (same) return applied({ needId: same.id });
  const plain = (n: { options: string | null; at_call: string | null; turn_id: string | null }) => n.options === null && n.at_call === null && n.turn_id === null;
  const before = edge.anchor === undefined && options.length === 0 ? open.filter(plain).at(-1) : undefined;
  if (before) {
    tx.sql.exec("UPDATE need SET what = ?, holds = ?, version = ? WHERE id = ?", what, (args.holds as string | null | undefined) || null, tx.version(), before.id);
    attention(tx, t.s, by);
    return applied({ needId: before.id });
  }
  if (open.length >= NEEDS_OPEN_MAX) return refuse("refused", "too_many_needs", { open: open.map((n) => ({ id: n.id, what: n.what })) });
  const needId = addNeed(tx, { sessionId: t.s.id, what, options: options.length > 0 ? options : null, recommend: recommend as number | null, holds: (args.holds as string | null | undefined) || null });
  attention(tx, t.s, by);
  return applied({ needId });
};

// ------------------------------------------------------------------ writers

const threadWriters: MutationFn = (tx, p, args) => {
  const w = args.writers;
  const valid = w === "members" || (Array.isArray(w) && w.length <= 100 && w.every((x) => typeof x === "string" && /^(user|agent):.+$/.test(x)));
  if (!valid) return refuse("invalid_request", "writers");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (!(p.kind === "platform" || ownsSession(p, t.s) || (isMember(p) && p.admin))) return refuse("not_found");
  // A bot is its owner's alone, and so is each of its conversations (design 031 1); of a published one, everything beneath it.
  const { s } = t;
  if (isSelf(s) || isConversation(tx.sql, s) || s.subject !== null) return refuse("refused", "bot_access");
  const ch = new Changes(tx, byFor(p, args));
  const writers = JSON.stringify(w === "members" ? "members" : [...new Set(w as string[])]);
  ch.set("session", s.id, { writers });
  const op = ch.op({ name: "thread.writers", args: { sid: s.id, writers: w }, sessionId: s.id, audience: s.audience });
  return applied({ op });
};

// ------------------------------------------------------------------ delete

/** Remove a thread (spec 39, `thread.delete`); the thread it was under has one agent fewer to hear from. */
export function deleteThread(tx: Tx, s: SessionRec): void {
  removeSession(tx, s);
  if (s.parent_session !== null && readSession(tx.sql, s.parent_session)) tx.sendAccess(s.parent_session);
}

/**
 * `thread.delete { sid, threads? }` (design 026 5.4): a thread with threads under it needs the choice
 * (`refused` `choose_threads`): `keep` leaves them, at the top level; `delete` removes them too.
 *
 * The reach rule of the Done cascade holds here: a thread the one deleting cannot see (another
 * member's private thread under a shared one) is never deleted and never named in the refusal. When
 * the thread above it goes, it becomes a top-level thread of its owner, with what is under it.
 */
const threadDelete: MutationFn = (tx, p, args) => {
  const { threads } = args;
  if (threads !== undefined && threads !== null && threads !== "keep" && threads !== "delete") return refuse("invalid_request", "threads");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (!ownerOnly(p, t.s)) return refuse("not_found");
  // It goes with its bot, and no other way (design 028 7.7).
  if (isConversation(tx.sql, t.s)) return refuse("refused", "is_conversation");
  // Those who talked to it keep what was said (design 031 1): it is marked Done.
  if (isPublished(t.s)) return refuse("refused", "published");
  // `keep` keeps work, never a thread with a conversation's key: that never leaves the thread it is beneath, so it goes with it.
  const keyed = childrenOf(tx.sql, t.s.id).filter((c) => c.conversation_key !== null);
  const under = childrenOf(tx.sql, t.s.id).filter((c) => c.conversation_key === null);
  const seen = under.filter((c) => seesSession(tx.sql, p, c));
  if (seen.length > 0 && !threads) return refuse("refused", "choose_threads", { threads: seen.map((c) => c.id) });
  // Kept, they would be at the top level, which nothing beneath a published bot leaves for (design 031 2).
  if (under.length > 0 && threads !== "delete" && t.s.subject !== null) return refuse("refused", "bot_boundary");
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  const top = (c: SessionRec) => ch.set("session", c.id, { parent_session: null, placed_by: by, position: tx.now });
  if (threads === "delete") {
    const all = descendantsOf(tx.sql, t.s.id).filter((d) => d.conversation_key === null);
    const going = new Set([t.s.id, ...all.filter((d) => seesSession(tx.sql, p, d)).map((d) => d.id)]);
    for (const d of all) if (!going.has(d.id) && d.parent_session !== null && going.has(d.parent_session)) top(d);
    // Each thread that goes takes the keyed threads beneath it along, wherever in the tree it is.
    for (const d of all) if (going.has(d.id)) for (const c of childrenOf(tx.sql, d.id)) if (c.conversation_key !== null) deleteThread(tx, c);
    for (const d of all.reverse()) if (going.has(d.id)) deleteThread(tx, d);
  } else {
    for (const c of under) top(c);
  }
  for (const c of keyed) deleteThread(tx, c);
  deleteThread(tx, t.s);
  return applied();
};

/** `thread.rename { sid, title }`: sets `title`, `title_by`; the old title joins `former_titles`. Inverse: the old two. */
const threadRename: MutationFn = (tx, p, args) => {
  const { sid, title } = args;
  if (typeof sid !== "string" || typeof title !== "string" || title.trim() === "" || title.length > 200) return refuse("invalid_request", "title");
  const session = readSession(tx.sql, sid);
  if (!session || !seesSession(tx.sql, p, session)) return refuse("not_found");
  if (p.kind === "agent") {
    if (reach(tx.sql, p, session) !== "act") return refuse("not_found");
    if (isPerson(session.title_by)) return refuse("refused", "user_set");
  } else if (!holderOnly(tx, p, session)) return refuse("not_found");

  const by = byOf(p);
  const next = title.trim();
  const former = parse<string[]>(session.former_titles, []);
  if (session.title !== null) former.push(session.title);
  tx.sql.exec("UPDATE session SET title = ?, title_by = ?, former_titles = ? WHERE id = ?", next, by, JSON.stringify(former.slice(-20)), sid);
  tx.stamp("session", sid);
  const op = tx.op({
    by,
    name: "thread.rename",
    args: { sid, title: next },
    inverse: { title: session.title, titleBy: session.title_by },
    fields: { title: next, title_by: by },
    sessionId: sid,
    audience: heldAudience(session),
  });
  return applied({ op });
};

export const THREAD_MUTATIONS = {
  "thread.rename": threadRename,
  "thread.place": threadPlace,
  "thread.done": threadDone,
  "thread.reopen": threadReopen,
  "work.done": workDone,
  "thread.keep": threadKeep,
  "thread.bot": threadBot,
  "thread.ready": threadReady,
  "thread.attention": threadAttention,
  "thread.writers": threadWriters,
  "thread.delete": threadDelete,
} satisfies Partial<Record<MutationName, MutationFn>>;
