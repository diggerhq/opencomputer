// The thread mutations of spec 39 and design 026 5.4: rename, place, done, reopen, keep, ready,
// attention, writers, delete. A row the caller may not see or change is `not_found`.

import { actorOwner, placedByPerson, targetOf } from "../actor.js";
import { byOf, type Principal } from "../../../auth/principal.js";
import { isPerson } from "../audience.js";
import { parse } from "../parse-json.js";
import { placeRefusal } from "../placement.js";
import { chainOf, childrenOf, descendantsOf, readSession, threadOfTrack, type SessionRec } from "../records.js";
import type { Tx } from "../tx.js";
import { isMember, isOwnSession, ownsSession, reach, seesSession } from "../who-may.js";
import { byFor, isSid, isStr, isTid, optStr } from "./args.js";
import { Changes } from "./changes.js";
import { finishOf, markDone } from "./done.js";
import { removeSession } from "./remove-session.js";
import { applied, refuse, type MutationFn, type MutationRefusal } from "./outcome.js";
import { NEED_OPTIONS_MAX, NEEDS_OPEN_MAX, type MutationName, type NeedOption } from "./table.js";
import { addNeed, addNote, closeNeeds, openNeeds } from "../needs.js";

type Thread = { s: SessionRec };

/** The thread `sid` names, if `p` may see it. */
export function threadOf(tx: Tx, p: Principal, sid: unknown): Thread | MutationRefusal {
  if (!isSid(sid)) return refuse("invalid_request", "sid");
  const s = readSession(tx.sql, sid);
  if (!s || !seesSession(tx.sql, p, s)) return refuse("not_found");
  return { s };
}

const isRefusal = (v: unknown): v is MutationRefusal => typeof v === "object" && v !== null && (v as { ok?: unknown }).ok === false;

/** 19.2: "They own the session" for a member; the platform (a rule) always; never an agent. */
const ownerOnly = (p: Principal, s: SessionRec): boolean => p.kind === "platform" || ownsSession(p, s);

/** 19.2: "It is the agent's own session" (the platform too); never a member. */
const ownAgent = (p: Principal, s: SessionRec): boolean => p.kind === "platform" || isOwnSession(p, s.id);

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
  // A person's actor (org/actor.ts) acts on their threads, which it sees no other way.
  const actor = actorOwner(tx.sql, p);
  const theirs = actor === null ? null : targetOf(tx.sql, actor, args.sid);
  const t = theirs ? { s: theirs } : threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  const { s } = t;

  if (actor !== null) {
    // It places what nobody has: a top-level thread, once.
    if (!theirs || (parent && !targetOf(tx.sql, actor, parent.id))) return refuse("not_found");
    if (s.parent_session !== null || placedByPerson(tx.sql, s) || tx.sql.exec("SELECT 1 FROM op WHERE session_id = ? AND name = 'thread.place' LIMIT 1", s.id).length > 0) return refuse("refused", "user_set");
  } else if (p.kind === "agent") {
    // It moves itself and what is under it, to under itself or a thread under it, to the top level, or
    // to another top-level thread of the same owner (where it may also start one).
    const into = parent === null || reach(tx.sql, p, parent) === "act" || (parent.parent_session === null && parent.owner === s.owner);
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

// ------------------------------------------------------------------ done, reopen, keep

/**
 * `thread.done` (design 026 5.4): the thread and every open thread under it are Done, each one
 * interrupted if it is working, and the open needs and proposals of everything it closed are
 * closed. One op, so Undo restores exactly what this Done closed.
 */
const threadDone: MutationFn = (tx, p, args) => {
  if (!optStr(args.outcome, 200)) return refuse("invalid_request", "outcome");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (!ownerOnly(p, t.s)) return refuse("not_found");
  if (t.s.done_at !== null) return applied();
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  markDone(ch, t.s, (args.outcome as string | null | undefined) || "done");
  tx.occurFor("thread.done", t.s, by);
  for (const under of descendantsOf(tx.sql, t.s.id)) {
    if (under.done_at !== null) continue;
    // Not a thread the one doing this cannot reach (another member's private thread under a shared
    // one): it stays open, and Undo restores exactly what was closed.
    if (!seesSession(tx.sql, p, under)) continue;
    // What it said of itself when it finished, if it did.
    markDone(ch, under, finishOf(ch, under));
    tx.occurFor("thread.done", under, by);
  }
  const op = ch.op({ name: "thread.done", args: { sid: t.s.id, outcome: args.outcome ?? null }, sessionId: t.s.id, audience: t.s.audience });
  return applied({ op });
};

/** The fields of a thread that is open again. */
const OPEN = { done_at: null, outcome: null, done_by: null, earlier_at: null } as const;

/** Reopen a thread and every Done thread above it (design 026 5.4), in `ch`. */
export function reopenChain(ch: Changes, s: SessionRec): void {
  ch.set("session", s.id, { ...OPEN, brought_back_at: ch.tx.now });
  for (const up of chainOf(ch.tx.sql, s).slice(1)) if (up.done_at !== null) ch.set("session", up.id, { ...OPEN, brought_back_at: ch.tx.now });
}

const threadReopen: MutationFn = (tx, p, args) => {
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (!ownerOnly(p, t.s)) return refuse("not_found");
  const ch = new Changes(tx, byFor(p, args));
  reopenChain(ch, t.s);
  const op = ch.op({ name: "thread.reopen", args: { sid: t.s.id }, sessionId: t.s.id, audience: t.s.audience });
  return applied({ op });
};

const threadKeep: MutationFn = (tx, p, args) => {
  if (typeof args.keep !== "boolean") return refuse("invalid_request", "keep");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (!ownerOnly(p, t.s)) return refuse("not_found");
  const ch = new Changes(tx, byFor(p, args));
  ch.set("session", t.s.id, args.keep ? { keep: 1, earlier_at: null } : { keep: 0 });
  const op = ch.op({ name: "thread.keep", args: { sid: t.s.id, keep: args.keep }, sessionId: t.s.id, audience: t.s.audience });
  return applied({ op });
};

// ------------------------------------------------------------------ ready, attention (the agent's own)

const threadReady: MutationFn = (tx, p, args) => {
  if (!isStr(args.what, 500)) return refuse("invalid_request", "what");
  if (args.resultId !== undefined && args.resultId !== null && !isStr(args.resultId, 100)) return refuse("invalid_request", "resultId");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  if (!ownAgent(p, t.s)) return refuse("not_found");
  const resultId = (args.resultId as string | null | undefined) ?? null;
  if (resultId !== null && tx.sql.exec("SELECT 1 FROM result WHERE id = ? AND session_id = ?", resultId, t.s.id).length === 0) return refuse("not_found", "result");
  const noteId = addNote(tx, { sessionId: t.s.id, what: args.what, resultId, audience: t.s.audience });
  tx.occurFor("thread.ready", t.s, byFor(p, args));
  return applied({ noteId });
};

/** A need's options as stored: at most NEED_OPTIONS_MAX, each a label and optionally what it leads to. Null when malformed. */
function optionsOf(v: unknown): NeedOption[] | null {
  if (!Array.isArray(v) || v.length > NEED_OPTIONS_MAX) return null;
  const out: NeedOption[] = [];
  for (const o of v) {
    if (typeof o !== "object" || o === null) return null;
    const { label, then } = o as { label?: unknown; then?: unknown };
    if (!isStr(label, 200) || !optStr(then, 500)) return null;
    out.push({ label, ...(typeof then === "string" && then !== "" ? { then } : {}) });
  }
  return out;
}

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
    tx.occurFor("thread.attention", t.s, by);
    return applied({ needId: before.id });
  }
  if (open.length >= NEEDS_OPEN_MAX) return refuse("refused", "too_many_needs", { open: open.map((n) => ({ id: n.id, what: n.what })) });
  const needId = addNeed(tx, { sessionId: t.s.id, what, options: options.length > 0 ? options : null, recommend: recommend as number | null, holds: (args.holds as string | null | undefined) || null, audience: t.s.audience });
  tx.occurFor("thread.attention", t.s, by);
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
  const ch = new Changes(tx, byFor(p, args));
  ch.set("session", t.s.id, { writers: JSON.stringify(w === "members" ? "members" : [...new Set(w as string[])]) });
  const op = ch.op({ name: "thread.writers", args: { sid: t.s.id, writers: w }, sessionId: t.s.id, audience: t.s.audience });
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
  const under = childrenOf(tx.sql, t.s.id);
  const seen = under.filter((c) => seesSession(tx.sql, p, c));
  if (seen.length > 0 && !threads) return refuse("refused", "choose_threads", { threads: seen.map((c) => c.id) });
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  const top = (c: SessionRec) => ch.set("session", c.id, { parent_session: null, placed_by: by, position: tx.now });
  if (threads === "delete") {
    const all = descendantsOf(tx.sql, t.s.id);
    const going = new Set([t.s.id, ...all.filter((d) => seesSession(tx.sql, p, d)).map((d) => d.id)]);
    for (const d of all) if (!going.has(d.id) && d.parent_session !== null && going.has(d.parent_session)) top(d);
    for (const d of all.reverse()) if (going.has(d.id)) deleteThread(tx, d);
  } else {
    for (const c of under) top(c);
  }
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
  } else if (p.kind !== "platform" && !ownsSession(p, session)) return refuse("not_found");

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
    audience: session.audience,
  });
  return applied({ op });
};

export const THREAD_MUTATIONS = {
  "thread.rename": threadRename,
  "thread.place": threadPlace,
  "thread.done": threadDone,
  "thread.reopen": threadReopen,
  "thread.keep": threadKeep,
  "thread.ready": threadReady,
  "thread.attention": threadAttention,
  "thread.writers": threadWriters,
  "thread.delete": threadDelete,
} satisfies Partial<Record<MutationName, MutationFn>>;
