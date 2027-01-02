// `need.answer`, `need.withdraw` (design 026 5.2).

import { crockfordId } from "../../../ids/crockford.js";
import { byOf } from "../../../auth/principal.js";
import { parse } from "../parse-json.js";
import { closedOf } from "../bot-state.js";
import { answerAsk } from "../asks.js";
import { answerCause } from "../contract.js";
import { answerNotice, answeredFromBotCard, answeredInConversation, closeNeed, needOfThread, openNeeds, readNeed, settle, type NeedAnswer, type NeedRec } from "../needs.js";
import { nameOfMember, readSession, type SessionRec } from "../records.js";
import { conversationFree, conversationOf, isSelf, personKey } from "../conversations.js";
import { RESUME } from "../schedule-need.js";
import { ownerLeft, scheduleOfNeed, type ScheduleRec } from "../schedule-rows.js";
import type { Tx } from "../tx.js";
import { release } from "../unattended.js";
import { isOwnSession, seesSession, isWriter } from "../who-may.js";
import type { Principal } from "../../../auth/principal.js";
import { optStr } from "./args.js";
import { applied, refuse, type MutationFn, type MutationOutcome, type MutationRefusal } from "./outcome.js";
import { scheduleChange, scheduleEnd } from "./schedule.js";
import type { MutationName, NeedOption } from "./table.js";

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
 * input is the person's words alone; a platform notice steered after it tells the agent which need they answer and
 * which are still open: an answer from a card answers that need alone, and its turn's cause says so, so that
 * `rule:reply` closes no other when the message reaches the log. No op:
 * an answer is a sent message and has no Undo. A published bot's ask of its owner is answered in ../asks.ts: it sends no message.
 */
const needAnswer: MutationFn = (tx, p, args) => {
  const { option, text } = args;
  if (option !== undefined && option !== null && !Number.isInteger(option)) return refuse("invalid_request", "option");
  // As long as a message typed in the box may be (`route.ts`): a typed answer is that message.
  if (!optStr(text, 100_000)) return refuse("invalid_request", "text");
  const words = typeof text === "string" && text.trim() !== "" ? text.trim() : null;
  if ((option === undefined || option === null) && words === null) return refuse("invalid_request", "text");
  const found = needOf(tx, p, args.needId);
  if ("ok" in found) return found;
  const { need, s } = found;
  if (p.kind === "agent" || !isWriter(tx.sql, p, s)) return refuse("not_found");
  // The answer is a message, and a published bot's log would refuse it with the need already closed.
  const closed = closedOf(tx.sql, s);
  if (closed) return refuse("refused", closed);
  if (need.proposal !== null) return answerAsk(tx, p, need, s, typeof option === "number" ? option : null, words);
  // What a person answers at a bot's own thread goes to their conversation with it (`say`): never to a thread a client gave its id.
  if (p.kind !== "platform" && isSelf(s) && !conversationFree(tx.sql, s, personKey(p.subject))) return refuse("refused", "conversation_taken");
  const ofThread = need.id === needOfThread(s.id);
  // What the platform's own said is over, as when the day ended while they typed: what they wrote is still their message.
  if (need.state !== "open" && words !== null && (ofThread || scheduleOfNeed(tx.sql, need.id))) return applied({ turnId: say(tx, s, p, words, { need, choice: null }) });
  if (need.state !== "open") return refuse("refused", "not_open", { state: need.state });
  const options = parse<NeedOption[]>(need.options, []);
  const index = typeof option === "number" ? option : null;
  if (index !== null && (index < 0 || index >= options.length)) return refuse("invalid_request", "option");
  const answer: NeedAnswer = { ...(index !== null ? { option: index } : {}), ...(words !== null ? { text: words } : {}), via: index !== null ? "choice" : "reply" };
  const by = byOf(p);
  const schedule = index === null ? null : scheduleOfNeed(tx.sql, need.id);
  if (schedule) {
    const done = pressed(tx, p, args, schedule, options[index!]!.label);
    return done.ok && words !== null ? applied({ ...(done.value as object | undefined), turnId: say(tx, s, p, words, { need, choice: options[index!]!.label }) }) : done;
  }
  if (ofThread) {
    if (words === null && ownerLeft(tx.sql, s.id)) return refuse("forbidden", "owner_gone");
    release(tx, s.id, by);
    // The agent did not raise it: what they wrote is a message like any other of theirs.
    return words === null ? applied() : applied({ turnId: say(tx, s, p, words, { need, choice: null }) });
  }
  closeNeed(tx, need, "answered", by, answer);
  settle(tx, s.id);
  const choice = index !== null ? options[index]! : null;
  const turnId = crockfordId("tn", 12);
  // A need its agent raised before the thread became a bot. Its own thread takes no person's turn (design 028 4.1): the
  // person's answer is their turn in their conversation with it, as everything they say to it is (`say`), and the
  // thread that asked is told what it was by the platform. Neither is refused, so the answer is never lost.
  if (p.kind !== "platform" && isSelf(s)) {
    const said = say(tx, s, p, answerText(choice, words), { need, choice: choice?.label ?? null });
    const who = nameOfMember(tx.sql, p.subject) ?? "A person";
    tx.accept(s.id, { id: turnId, kind: "turn", body: { input: answeredInConversation(need, who, answerText(choice, words)), ifBusy: "queue" }, cause: "platform:reply" });
    return applied({ turnId: said });
  }
  tx.accept(s.id, { id: turnId, kind: "turn", body: { input: answerText(choice, words), ifBusy: "queue" }, cause: answerCause(need.id) }, p.kind === "platform" ? undefined : p);
  // After the person's turn, so that it steers into it when the thread was idle; when it was busy, the notice is whole without the message.
  tx.accept(s.id, { id: crockfordId("tn", 12), kind: "turn", body: { input: answerNotice({ need, choice: choice?.label ?? null }, openNeeds(tx.sql, s.id)), ifBusy: "steer" }, cause: "platform:reply" });
  return applied({ turnId });
};

/**
 * A person's words to the thread, as their own turn: its id. A bot's own thread takes no turn of a person (design 028
 * 4.1): what was typed on a need there goes to that person's conversation with the bot, which is told what it answers.
 */
function say(tx: Tx, s: SessionRec, p: Principal, input: string | null, about: { need: NeedRec; choice: string | null }): string {
  const id = crockfordId("tn", 12);
  if (p.kind !== "platform" && isSelf(s)) {
    // Their message is their words alone, as they see it; what it answers is the platform's notice after it, which the
    // transcript does not draw. It answers this need and no other: one open in the conversation itself stays open (feed.ts).
    const { s: conv } = conversationOf(tx, s, personKey(p.subject), { firstInput: input ?? "", turnId: id, as: p, cause: answerCause(about.need.id) });
    tx.accept(conv.id, { id: crockfordId("tn", 12), kind: "turn", body: { input: answeredFromBotCard(about), ifBusy: "steer" }, cause: "platform:reply" });
    return id;
  }
  tx.accept(s.id, { id, kind: "turn", body: { input: input ?? "", ifBusy: "queue" } }, p.kind === "platform" ? undefined : p);
  return id;
}

/** A choice on the platform's own need about a schedule does what it says, and sends no turn of itself: the need closes with it (`scheduleChanged`). */
function pressed(tx: Tx, p: Principal, args: Record<string, unknown>, l: ScheduleRec, label: string): MutationOutcome {
  const at = { ...args, sid: l.session_id, scheduleId: l.id };
  return label === RESUME ? scheduleChange(tx, p, { ...at, status: "active" }, {}) : scheduleEnd(tx, p, at, {});
}

/** `need.withdraw { needId, why? }`: the thread's own agent's, for a question that no longer matters. */
const needWithdraw: MutationFn = (tx, p, args) => {
  if (!optStr(args.why, 500)) return refuse("invalid_request", "why");
  const found = needOf(tx, p, args.needId);
  if ("ok" in found) return found;
  const { need, s } = found;
  if (!(p.kind === "platform" || isOwnSession(p, s.id)) || need.id === needOfThread(s.id) || need.proposal !== null) return refuse("not_found");
  if (need.state !== "open") return need.state === "withdrawn" ? applied() : refuse("refused", "not_open", { state: need.state });
  closeNeed(tx, need, "withdrawn", byOf(p));
  settle(tx, s.id);
  return applied();
};

export const NEED_MUTATIONS = {
  "need.answer": needAnswer,
  "need.withdraw": needWithdraw,
} satisfies Partial<Record<MutationName, MutationFn>>;
