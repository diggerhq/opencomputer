// `work.edit { items, why, opId? }` (work 182): a person's actor arranges their threads, several at
// once, as one op and so one Undo. It touches where a thread is, its name, and whether it is in
// Earlier or done; never what an agent is working on.
//
// What may be done depends on who asked. With `opId`, a message the person sent elsewhere and the
// actor is still asked about, they said so in words: applied, except what cannot be simply undone,
// which is offered as a proposal (done, and a move that changes who can read something). Without it
// nobody asked: only a thread that just began outside the app, and that nobody has placed, is put under another.

import { byOf } from "../../../auth/principal.js";
import { crockfordId } from "../../../ids/crockford.js";
import { actorOwner, arranged, changesReaders, nameOf, readRoute, targetOf, unplaced, type RouteEdit } from "../actor.js";
import { endedForGood } from "../bot-state.js";
import { parse } from "../parse-json.js";
import { placeRefusal } from "../placement.js";
import { descendantsOf, readSession, type SessionRec } from "../records.js";
import { summaryOf, working } from "../summary.js";
import type { Tx } from "../tx.js";
import { isSid, isStr } from "./args.js";
import { Changes } from "./changes.js";
import { openProposal } from "./doc.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import { WORK_EDIT_MAX, type MutationName, type WorkEditItem, type WorkEditResult } from "./table.js";
import { reopenChain } from "./done.js";

type Change = WorkEditResult["change"];
/** What came of one change: done, waiting for the person's word, or not to be done. */
type Outcome = { result: "applied" } | { result: "offered"; proposalId: string; held?: boolean } | { result: "refused"; reason: string };
const ok: Outcome = { result: "applied" };
const no = (reason: string): Outcome => ({ result: "refused", reason });

function itemsOf(v: unknown): WorkEditItem[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > WORK_EDIT_MAX) return null;
  for (const i of v as unknown[]) {
    if (typeof i !== "object" || i === null) return null;
    const { thread, under, title, earlier, done } = i as Record<string, unknown>;
    if (!isSid(thread)) return null;
    if (under !== undefined && under !== null && !isSid(under)) return null;
    if (title !== undefined && !(isStr(title, 200) && title.trim() !== "")) return null;
    if (earlier !== undefined && typeof earlier !== "boolean") return null;
    if (done !== undefined && typeof done !== "boolean") return null;
  }
  return v as WorkEditItem[];
}

/** An open proposal of `kind` on `s`: the one its own agent finished with, when it said it is done, else a new one. */
function offer(tx: Tx, by: string, s: SessionRec, kind: "done" | "move", what: string, args: unknown): Outcome {
  const held = kind === "done" ? tx.sql.exec<{ id: string }>("SELECT id FROM proposal WHERE target = ? AND kind = 'done' AND state = 'open'", s.id)[0] : undefined;
  if (held) return { result: "offered", proposalId: held.id, held: true };
  const id = crockfordId("prp");
  openProposal(tx, { id, kind, target: s.id, by, what, args });
  return { result: "offered", proposalId: id };
}

function place(ch: Changes, s: SessionRec, under: string | null, owner: string, asked: boolean): Outcome {
  const { tx } = ch;
  const parent = under === null ? null : targetOf(tx.sql, owner, under);
  if (under !== null && !parent) return no("under_not_found");
  const free = unplaced(tx.sql, s);
  // They have said where it goes, even when it is there already.
  if (asked) tx.sql.exec("DELETE FROM began WHERE session_id = ?", s.id);
  if (s.parent_session === under) return no("already");
  if (parent && parent.done_at !== null) return no("under_done");
  if (!asked && !free) return no("not_yours_to_place");
  const refused = placeRefusal(tx.sql, s.id, under);
  if (refused) return no(refused);
  if (parent && changesReaders(tx.sql, s, parent)) return asked ? offer(tx, ch.by, s, "move", "Move it, which changes who can read it", { parent: parent.id }) : no("changes_who_reads");
  // Asked for in words, it is the person's own choice, which agents leave as it is (design 026 5.5).
  ch.set("session", s.id, { parent_session: under, placed_by: asked ? `user:${owner}` : ch.by, position: tx.now });
  tx.occurFor("thread.placed", s, ch.by);
  return ok;
}

/** Only ever asked for, so the name is the person's. */
function rename(ch: Changes, s: SessionRec, title: string): Outcome {
  const next = title.trim();
  if (s.title === next) return no("already");
  if (s.title !== null) {
    const former = [...parse<string[]>(s.former_titles, []), s.title].slice(-20);
    ch.tx.sql.exec("UPDATE session SET former_titles = ? WHERE id = ?", JSON.stringify(former), s.id);
  }
  ch.set("session", s.id, { title: next, title_by: `user:${s.owner}` });
  return ok;
}

/** In Earlier with every open thread of the person's under it, unless one of them is at work or waits on the person; back, with the threads above it. */
function setEarlier(ch: Changes, s: SessionRec, earlier: boolean): Outcome {
  const { sql } = ch.tx;
  if (s.done_at !== null) return no("done");
  if (earlier === (s.earlier_at !== null)) return no("already");
  if (!earlier) {
    for (let at: SessionRec | null = s, hops = 0; at && hops < 64; hops++) {
      if (at.earlier_at !== null && at.done_at === null) ch.set("session", at.id, { earlier_at: null, brought_back_at: ch.tx.now });
      at = at.parent_session === null ? null : readSession(sql, at.parent_session);
    }
    return ok;
  }
  if (s.bot === 1) return no("is_bot");
  const all = [s, ...descendantsOf(sql, s.id)].filter((t) => t.done_at === null && t.owner === s.owner);
  if (all.some((t) => t.blocked === 1)) return no("waits_on_them");
  if (all.some((t) => working(summaryOf(t)))) return no("working");
  for (const t of all) ch.set("session", t.id, { earlier_at: ch.tx.now, keep: 0 });
  return ok;
}

function setDone(ch: Changes, s: SessionRec, done: boolean): Outcome {
  if (done === (s.done_at !== null)) return no("already");
  if (done) return offer(ch.tx, ch.by, s, "done", "Mark this done", {});
  if (endedForGood(ch.tx.sql, s)) return no("bot_ended");
  reopenChain(ch, s);
  return ok;
}

const workEdit: MutationFn = (tx, p, args) => {
  const owner = actorOwner(tx.sql, p);
  if (!owner) return refuse("not_found");
  const items = itemsOf(args.items);
  if (!items) return refuse("invalid_request", "items");
  if (!isStr(args.why, 200)) return refuse("invalid_request", "why");
  const asked = args.opId !== undefined && args.opId !== null;
  const r = asked && typeof args.opId === "string" ? readRoute(tx.sql, args.opId) : null;
  if (asked && (!r || r.owner !== owner)) return refuse("not_found", "opId");
  if (r && r.args.state !== "asking") return refuse("refused", "too_late");

  const ch = new Changes(tx, byOf(p));
  const told = new Map<string, Told>();
  /** `run` for every item that wants `change`; again for those that found no room, while another item's move may yet make it. */
  const each = (change: Change, wants: (i: WorkEditItem) => boolean, run: (s: SessionRec, i: WorkEditItem) => Outcome) => {
    let todo = [...items.entries()].filter(([, item]) => wants(item));
    for (let moved = true; moved && todo.length > 0; ) {
      moved = false;
      todo = todo.filter(([n, item]) => {
        // Read anew each time: a change before this one may have moved it.
        const s = targetOf(tx.sql, owner, item.thread);
        const out = !s ? no("not_found") : s.subject !== null ? no("bot_boundary") : !asked && change !== "under" ? no("not_asked") : run(s, item);
        told.set(`${n} ${change}`, { thread: item.thread, change, ...out, name: s ? nameOf(s) : item.thread, item });
        if (out.result === "applied") moved = true;
        return out.result === "refused" && (out.reason === "cycle" || out.reason === "too_deep");
      });
    }
  };
  each("done", (i) => i.done === false, (s) => setDone(ch, s, false));
  each("under", (i) => i.under !== undefined, (s, i) => place(ch, s, i.under!, owner, asked));
  each("title", (i) => i.title !== undefined, (s, i) => rename(ch, s, i.title!));
  each("earlier", (i) => i.earlier !== undefined, (s, i) => setEarlier(ch, s, i.earlier!));
  each("done", (i) => i.done === true, (s) => setDone(ch, s, true));
  // In the order they were asked for.
  const results = items.flatMap((_, n) => (["under", "title", "earlier", "done"] as const).flatMap((change) => told.get(`${n} ${change}`) ?? []));

  const did = results.filter((x) => x.result === "applied");
  const why = args.why as string;
  const putAway = Object.values(ch.after).filter((row) => typeof row.earlier_at === "number").length;
  const op =
    did.length === 0
      ? null
      : ch.op({ name: "work.edit", args: { items: did.map((x) => ({ thread: x.thread, [x.change]: x.item[x.change] ?? null })), why }, audience: `member:${owner}` });
  // Else nothing came of it: the message is still to be answered, and may yet be delivered. That all of it was so already is an answer.
  const answered = results.some((x) => x.result !== "refused") || (results.length > 0 && results.every((x) => x.reason === "already"));
  if (r && answered) arranged(tx, r, inWords(tx, op, results, putAway - did.filter((x) => x.change === "earlier" && x.item.earlier === true).length), why);
  return applied({ op, answered, items: results.map(({ thread, change, result, reason }) => ({ thread, change, result, ...(reason ? { reason } : {}) })) });
};

// ------------------------------------------------------------------ in words

type Told = WorkEditResult & { proposalId?: string; held?: boolean; name: string; item: WorkEditItem };
const title = (text: string) => `“${text.length > 60 ? `${text.slice(0, 60)}…` : text}”`;
const threads = (list: Told[]) => (list.length === 1 ? title(list[0]!.name) : `${list.length} threads`);
const LEFT: Record<string, string> = {
  already: "it was so already",
  working: "it is working",
  waits_on_them: "it waits on you",
  done: "it is done",
  too_deep: "threads go three deep",
  cycle: "it would be under itself",
  not_top: "a bot is not put under another thread",
  is_conversation: "a bot's conversation stays where it is, with nothing under it",
  conversation_taken: "another thread has the id its owner's conversation with it would have",
  is_bot: "a bot stays in the list",
  bot_boundary: "a published bot is changed on its own page, and nothing moves in or out of it",
  under_done: "that thread is done",
  not_found: "it is not one of your threads",
  under_not_found: "there is no such thread to put it under",
};

const LEFT_SHOWN = 3;
function leftInWords(left: Told[]): string | null {
  // A thread that was not found has no name to show, only its id.
  const name = (x: Told) => (x.reason === "not_found" ? "one" : title(x.name));
  const why = (x: Told) => LEFT[x.reason ?? ""];
  if (left.length === 0) return null;
  if (left.length === 1) return `Left ${name(left[0]!)} as it was${why(left[0]!) ? `: ${why(left[0]!)}` : ""}`;
  const more = left.length - LEFT_SHOWN;
  return `Left as they were: ${left.slice(0, LEFT_SHOWN).map((x) => `${name(x)}${why(x) ? ` (${why(x)})` : ""}`).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** What a `work.edit` came to, as its person reads it. `also`: threads put in Earlier with the ones named. */
function inWords(tx: Tx, op: string | null, results: Told[], also: number): RouteEdit {
  const of = (change: Change, value?: unknown) => results.filter((x) => x.result === "applied" && x.change === change && (value === undefined || (x.item[change] ?? null) === value));
  const parts: string[] = [];
  for (const under of new Set(of("under").map((x) => x.item.under ?? null))) {
    const parent = under ? readSession(tx.sql, under) : null;
    parts.push(`moved ${threads(of("under", under))} ${parent ? `under ${title(nameOf(parent))}` : "to the top level"}`);
  }
  const named = of("title");
  if (named.length > 0) parts.push(named.length === 1 ? `renamed ${title(named[0]!.name)} to ${title(named[0]!.item.title!.trim())}` : `renamed ${named.length} threads`);
  const away = of("earlier", true);
  if (away.length > 0) parts.push(`put ${threads(away)} in Earlier${also > 0 ? ` with the ${also === 1 ? "thread" : `${also} threads`} under ${away.length === 1 ? "it" : "them"}` : ""}`);
  if (of("earlier", false).length > 0) parts.push(`brought back ${threads(of("earlier", false))}`);
  if (of("done", false).length > 0) parts.push(`reopened ${threads(of("done", false))}`);
  const did = parts.join(", ");
  // What was so already is worth a word only when nothing else came of it.
  const refused = results.filter((x) => x.result === "refused");
  const left = refused.filter((x) => x.reason !== "already" || refused.length === results.length);
  return {
    op,
    did: did === "" ? null : did[0]!.toUpperCase() + did.slice(1),
    offers: results.flatMap((x) => {
      if (!x.proposalId) return [];
      const parent = x.change === "under" && x.item.under ? readSession(tx.sql, x.item.under) : null;
      return [
        parent
          ? { proposalId: x.proposalId, kind: "move" as const, what: `Move ${title(x.name)} under ${title(nameOf(parent))}, which changes who can read them` }
          : { proposalId: x.proposalId, kind: "done" as const, what: `Mark ${title(x.name)} done`, ...(x.held ? { held: true } : {}) },
      ];
    }),
    left: leftInWords(left),
  };
}

export const EDIT_MUTATIONS = { "work.edit": workEdit } satisfies Partial<Record<MutationName, MutationFn>>;
