// A thread's page (design 026 4.3): `page.set`, by which the thread's agent keeps the summary and suggested
// replies above the text box (work 189), and it or a person arranges the lists beside the conversation (`items`,
// work 176; ../page.ts reads them); and `page.dismiss`, by which its owner puts the summary away.
//
// Invariants: all of a `page.set` or none; only the agent writes the summary and the replies and only the owner puts them away; a summary is replaced whole; what was
// put away comes back only when the agent writes something else, never because it repeats itself; a
// dismissal sends the agent nothing then: it hears of a question put away with the person's next
// message (needs.ts `takeDismissed`), so that putting something away starts no work.

import type { Principal } from "../../../auth/principal.js";
import { isPerson } from "../audience.js";
import { hasLink, linkSummary } from "../links.js";
import { openNeeds, readNeed, settle, type NeedAnswer } from "../needs.js";
import { arrangementOf, madeOnPage } from "../page.js";
import { parse } from "../parse-json.js";
import { isConversation, readSession } from "../records.js";
import { heldAudience, ofSeveral } from "../conversations.js";
import { isOwnSession, writesSession } from "../who-may.js";
import { byFor, isSid, isStr } from "./args.js";
import { answerAsk, NO } from "../asks.js";
import { Changes } from "./changes.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import { repliesProblem, summaryProblem } from "./summary-text.js";
import { PAGE_ITEMS_MAX, type MutationName, type PageItem } from "./table.js";
import { isRefusal, holderOnly, ownAgent, threadOf } from "./thread.js";

/** `summary`, `replies`. No op: it is the agent's own words about its thread, and it writes them often. */
const say: MutationFn = (tx, p, args) => {
  const { summary, replies } = args;
  if (summary !== undefined && (typeof summary !== "string" || summary.length > 10_000 || summary.trim() === "")) return refuse("invalid_request", "summary");
  if (replies !== undefined && !(Array.isArray(replies) && replies.length <= 100 && replies.every((r) => typeof r === "string" && r.length <= 10_000))) return refuse("invalid_request", "replies");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  const { s } = t;
  if (!ownAgent(p, s)) return refuse("not_found");
  // The summary is the bot's, kept by its own thread; a conversation reads it (design 028 5.1).
  if (summary !== undefined && isConversation(tx.sql, s)) return refuse("refused", "is_conversation");

  const text = typeof summary === "string" ? summary.trim() : s.page_summary;
  const pressed = replies === undefined ? null : [...new Set((replies as string[]).map((r) => r.replace(/\s+/g, " ").trim()).filter(Boolean))];
  const problem = (typeof summary === "string" ? summaryProblem(summary) : null) ?? (pressed ? repliesProblem(pressed) : null);
  if (problem) return refuse("refused", problem);
  // Pressed, a reply is the person's message: a link in it would be theirs (links.ts).
  if (pressed?.some(hasLink)) return refuse("refused", "A suggested reply cannot hold a link to a thread; put it in the summary.");
  if (text === null) return refuse("refused", "This thread has no summary yet; write one.");

  const isNew = text !== s.page_summary || (pressed !== null && pressed.length > 0 && JSON.stringify(pressed) !== JSON.stringify(parse<string[]>(s.page_replies, [])));
  tx.sql.exec("UPDATE session SET page_summary = ?, page_summary_at = ?, page_hidden_at = ? WHERE id = ?", text, tx.now, isNew ? null : s.page_hidden_at, s.id);
  if (text !== s.page_summary) linkSummary(tx, s, text, tx.now);
  if (pressed) tx.sql.exec("UPDATE session SET page_replies = ?, page_replies_at = ? WHERE id = ?", pressed.length ? JSON.stringify(pressed) : null, pressed.length ? tx.now : null, s.id);
  tx.stamp("session", s.id);
  return applied();
};

const isItem = (v: unknown): v is PageItem => {
  if (typeof v !== "object" || v === null) return false;
  const { id, visible, ...more } = v as Record<string, unknown>;
  // A property this Org does not know is refused, not dropped: the caller would believe it was set.
  return isStr(id, 100) && (visible === undefined || typeof visible === "boolean") && Object.keys(more).length === 0;
};

/** `items`: writes only what differs from how the page is, so asking for what is already so is no change and no op. */
const arrange: MutationFn = (tx, p: Principal, args) => {
  const { sid, items } = args;
  if (!isSid(sid)) return refuse("invalid_request", "sid");
  if (!Array.isArray(items) || items.length === 0 || items.length > PAGE_ITEMS_MAX || !items.every(isItem)) return refuse("invalid_request", "items");
  const s = readSession(tx.sql, sid);
  // Of a conversation of several, what one of them put away would be gone for the others.
  if (!s || !(isOwnSession(p, sid) || (writesSession(tx.sql, p, s) && !ofSeveral(s)))) return refuse("not_found");

  // The last word on a thing named twice.
  const asked = new Map((items as PageItem[]).map((i) => [i.id, i]));
  const fixed = [...asked.keys()].filter((id) => /^(nd|cs)_/.test(id));
  if (fixed.length > 0) return refuse("refused", "always_visible", { items: fixed });
  const made = new Set(madeOnPage(tx.sql, p, s).map((m) => m.made.id));
  const unknown = [...asked.keys()].filter((id) => !made.has(id));
  if (unknown.length > 0) return refuse("not_found", "not_on_page", { items: unknown });

  const have = new Map(arrangementOf(tx.sql, sid).map((a) => [a.thing, a]));
  const change = [...asked.values()].filter((i) => i.visible !== undefined && i.visible !== ((have.get(i.id)?.visible ?? 1) === 1));
  if (p.kind === "agent") {
    const theirs = change.filter((i) => isPerson(have.get(i.id)?.set_by)).map((i) => i.id);
    if (theirs.length > 0) return refuse("refused", "user_set", { items: theirs });
  }
  if (change.length === 0) return applied();

  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  for (const i of change) {
    const id = `${sid}:${i.id}`;
    // The default as a row, so that the op has a before to go back to.
    if (!have.has(i.id)) tx.sql.exec("INSERT INTO arrangement (id, session_id, thing, visible, set_by, version, audience) VALUES (?, ?, ?, 1, NULL, ?, ?)", id, sid, i.id, tx.version(), heldAudience(s));
    ch.set("arrangement", id, { visible: i.visible ? 1 : 0, set_by: by });
  }
  return applied({ op: ch.op({ name: "page.set", args: { sid, items: change }, sessionId: sid, audience: heldAudience(s) }) });
};

/** `page.set { sid, summary?, replies?, items? }`. A refusal of either part undoes the other (run.ts). */
const pageSet: MutationFn = (tx, p, args, edge) => {
  if (args.items === undefined) return say(tx, p, args, edge);
  const arranged = arrange(tx, p, args, edge);
  if (isRefusal(arranged) || (args.summary === undefined && args.replies === undefined)) return arranged;
  const said = say(tx, p, args, edge);
  return isRefusal(said) ? said : arranged;
};

/** `page.dismiss { sid, needId?, proposalId? }`. One op, so that Undo brings back exactly what was put away. */
const pageDismiss: MutationFn = (tx, p, args) => {
  const { needId, proposalId } = args;
  if (needId !== undefined && typeof needId !== "string") return refuse("invalid_request", "needId");
  if (proposalId !== undefined && typeof proposalId !== "string") return refuse("invalid_request", "proposalId");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  const { s } = t;
  if (!holderOnly(tx, p, s)) return refuse("not_found");
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  if (needId !== undefined) {
    const need = readNeed(tx.sql, needId);
    if (need?.session_id !== s.id) return refuse("not_found", "needId");
    if (need.state !== "open") return refuse("refused", "not_open", { state: need.state });
    // Those who asked wait for an answer: putting the ask away is a no.
    if (need.proposal !== null) return answerAsk(tx, p, need, s, NO, null);
    ch.set("need", need.id, { state: "void", answer: JSON.stringify({ via: "dismiss" } satisfies NeedAnswer), answered_by: by, answered_at: tx.now });
    settle(tx, s.id);
  }
  const offers = tx.sql.exec<{ id: string }>("SELECT id FROM proposal WHERE target = ? AND state = 'open'", s.id).map((r) => r.id);
  if (proposalId !== undefined) {
    if (!offers.includes(proposalId)) return refuse("refused", "not_open");
    ch.set("proposal", proposalId, { state: "dismissed" });
  }
  // What is still to decide stays, with the summary that explains it.
  if (openNeeds(tx.sql, s.id).length === 0 && offers.every((id) => id === proposalId)) ch.set("session", s.id, { page_hidden_at: tx.now, page_replies: null });
  return applied({ op: ch.op({ name: "page.dismiss", args: { sid: s.id, ...(needId ? { needId } : {}), ...(proposalId ? { proposalId } : {}) }, sessionId: s.id, audience: heldAudience(s) }) });
};

export const PAGE_MUTATIONS = { "page.set": pageSet, "page.dismiss": pageDismiss } satisfies Partial<Record<MutationName, MutationFn>>;
