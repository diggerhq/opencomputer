// `need.answer`, `need.withdraw` (design 026 5.2), and `say` (5.8), which is in the table (table.ts) so that
// every client sends by one route but is not built yet (work 174, stage 4): it answers as an unknown name does.

import { crockfordId } from "../../../ids/crockford.js";
import { byOf } from "../../../auth/principal.js";
import { parse } from "../parse-json.js";
import { closeNeed, closeNeeds, readNeed, replyNotice, settle, type NeedAnswer, type NeedRec } from "../needs.js";
import { readSession, type SessionRec } from "../records.js";
import type { Tx } from "../tx.js";
import { isOwnSession, seesSession, writesSession } from "../who-may.js";
import type { Principal } from "../../../auth/principal.js";
import { optStr } from "./args.js";
import { applied, refuse, type MutationFn, type MutationRefusal } from "./outcome.js";
import type { MutationName, NeedOption } from "./table.js";

const notYet: MutationFn = () => refuse("invalid_request", "unknown_mutation");

/** The need `needId` names and its thread, if `p` may see the thread. */
function needOf(tx: Tx, p: Principal, needId: unknown): { need: NeedRec; s: SessionRec } | MutationRefusal {
  if (typeof needId !== "string" || !/^nd_[0-9A-Za-z]{4,40}$/.test(needId)) return refuse("invalid_request", "needId");
  const need = readNeed(tx.sql, needId);
  const s = need ? readSession(tx.sql, need.session_id) : null;
  if (!need || !s || !seesSession(tx.sql, p, s)) return refuse("not_found");
  return { need, s };
}

/** The answer as the thread reads it: only what the person said, the same whether pressed on home or typed here. Which need it answers is the platform's notice (`replyNotice`), never their words. */
function answerText(option: NeedOption | null, text: string | null): string {
  return option && text ? `${option.label}\n\n${text}` : (option?.label ?? text ?? "");
}

/**
 * `need.answer { needId, option?, text? }`: records the answer and sends it to the thread as a turn
 * authored by the person who gave it, queued as a message typed in the thread's box is. `via` is
 * `choice` when a choice was pressed (with or without words) and `reply` when only words were typed. The turn's
 * input is the person's words alone; a platform notice steered after it tells the agent which need they answer,
 * and, as any message of theirs does (`rule:reply`), closes the thread's other open needs and names them. No op:
 * an answer is a sent message and has no Undo.
 */
const needAnswer: MutationFn = (tx, p, args) => {
  const { option, text } = args;
  if (option !== undefined && option !== null && !Number.isInteger(option)) return refuse("invalid_request", "option");
  if (!optStr(text, 10_000)) return refuse("invalid_request", "text");
  const words = typeof text === "string" && text.trim() !== "" ? text.trim() : null;
  if ((option === undefined || option === null) && words === null) return refuse("invalid_request", "text");
  const found = needOf(tx, p, args.needId);
  if ("ok" in found) return found;
  const { need, s } = found;
  if (p.kind === "agent" || !writesSession(tx.sql, p, s)) return refuse("not_found");
  if (need.state !== "open") return refuse("refused", "not_open", { state: need.state });
  const options = parse<NeedOption[]>(need.options, []);
  const index = typeof option === "number" ? option : null;
  if (index !== null && (index < 0 || index >= options.length)) return refuse("invalid_request", "option");
  const answer: NeedAnswer = { ...(index !== null ? { option: index } : {}), ...(words !== null ? { text: words } : {}), via: index !== null ? "choice" : "reply" };
  const by = byOf(p);
  closeNeed(tx, need, "answered", by, answer);
  // rule:reply here rather than when the message reaches the log, so that one notice says all of it.
  const closed = closeNeeds(tx, s.id, "answered", by, { via: "reply" });
  settle(tx, s.id);
  const choice = index !== null ? options[index]! : null;
  const turnId = crockfordId("tn", 12);
  tx.accept(s.id, { id: turnId, kind: "turn", body: { input: answerText(choice, words), ifBusy: "queue" } }, p.kind === "platform" ? undefined : p);
  // After the person's turn, so that it steers into it when the thread was idle; when it was busy, the notice is whole without the message.
  tx.accept(s.id, { id: crockfordId("tn", 12), kind: "turn", body: { input: replyNotice(closed, { need, choice: choice?.label ?? null }), ifBusy: "steer" }, cause: "platform:reply" });
  return applied({ turnId });
};

/** `need.withdraw { needId, why? }`: the thread's own agent's, for a question that no longer matters. */
const needWithdraw: MutationFn = (tx, p, args) => {
  if (!optStr(args.why, 500)) return refuse("invalid_request", "why");
  const found = needOf(tx, p, args.needId);
  if ("ok" in found) return found;
  const { need, s } = found;
  if (!(p.kind === "platform" || isOwnSession(p, s.id))) return refuse("not_found");
  if (need.state !== "open") return need.state === "withdrawn" ? applied() : refuse("refused", "not_open", { state: need.state });
  closeNeed(tx, need, "withdrawn", byOf(p));
  settle(tx, s.id);
  return applied();
};

export const NEED_MUTATIONS = {
  "need.answer": needAnswer,
  "need.withdraw": needWithdraw,
  say: notYet,
} satisfies Partial<Record<MutationName, MutationFn>>;
