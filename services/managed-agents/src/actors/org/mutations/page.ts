// What stands above a thread's text box (design 026 4.3; work 189): `page.set`, by which the thread's agent keeps
// its summary and suggested replies, and `page.dismiss`, by which its owner puts them away.
//
// Invariants: only the agent writes them and only the owner puts them away; a summary is replaced whole; what was
// put away comes back only when the agent writes something else, never because it repeats itself; a
// dismissal sends the agent nothing then: it hears of a question put away with the person's next
// message (needs.ts `takeDismissed`), so that putting something away starts no work.

import { openNeeds, readNeed, settle, type NeedAnswer } from "../needs.js";
import { parse } from "../parse-json.js";
import { byFor } from "./args.js";
import { Changes } from "./changes.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import { repliesProblem, summaryProblem } from "./summary-text.js";
import type { MutationName } from "./table.js";
import { isRefusal, ownAgent, ownerOnly, threadOf } from "./thread.js";

/** `page.set { sid, summary?, replies? }`. No op: it is the agent's own words about its thread, and it writes them often. */
const pageSet: MutationFn = (tx, p, args) => {
  const { summary, replies } = args;
  if (summary !== undefined && (typeof summary !== "string" || summary.length > 10_000 || summary.trim() === "")) return refuse("invalid_request", "summary");
  if (replies !== undefined && !(Array.isArray(replies) && replies.length <= 100 && replies.every((r) => typeof r === "string" && r.length <= 10_000))) return refuse("invalid_request", "replies");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  const { s } = t;
  if (!ownAgent(p, s)) return refuse("not_found");

  const text = typeof summary === "string" ? summary.trim() : s.page_summary;
  const pressed = replies === undefined ? null : [...new Set((replies as string[]).map((r) => r.replace(/\s+/g, " ").trim()).filter(Boolean))];
  const problem = (typeof summary === "string" ? summaryProblem(summary) : null) ?? (pressed ? repliesProblem(pressed) : null);
  if (problem) return refuse("refused", problem);
  if (text === null) return refuse("refused", "This thread has no summary yet; write one.");

  const isNew = text !== s.page_summary || (pressed !== null && pressed.length > 0 && JSON.stringify(pressed) !== JSON.stringify(parse<string[]>(s.page_replies, [])));
  tx.sql.exec("UPDATE session SET page_summary = ?, page_summary_at = ?, page_hidden_at = ? WHERE id = ?", text, tx.now, isNew ? null : s.page_hidden_at, s.id);
  if (pressed) tx.sql.exec("UPDATE session SET page_replies = ?, page_replies_at = ? WHERE id = ?", pressed.length ? JSON.stringify(pressed) : null, pressed.length ? tx.now : null, s.id);
  tx.stamp("session", s.id);
  return applied();
};

/** `page.dismiss { sid, needId?, proposalId? }`. One op, so that Undo brings back exactly what was put away. */
const pageDismiss: MutationFn = (tx, p, args) => {
  const { needId, proposalId } = args;
  if (needId !== undefined && typeof needId !== "string") return refuse("invalid_request", "needId");
  if (proposalId !== undefined && typeof proposalId !== "string") return refuse("invalid_request", "proposalId");
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  const { s } = t;
  if (!ownerOnly(p, s)) return refuse("not_found");
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  if (needId !== undefined) {
    const need = readNeed(tx.sql, needId);
    if (need?.session_id !== s.id) return refuse("not_found", "needId");
    if (need.state !== "open") return refuse("refused", "not_open", { state: need.state });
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
  return applied({ op: ch.op({ name: "page.dismiss", args: { sid: s.id, ...(needId ? { needId } : {}), ...(proposalId ? { proposalId } : {}) }, sessionId: s.id, audience: s.audience }) });
};

export const PAGE_MUTATIONS = { "page.set": pageSet, "page.dismiss": pageDismiss } satisfies Partial<Record<MutationName, MutationFn>>;
