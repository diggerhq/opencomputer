// The last exchange with a session (design 025 sections 5.3, 8.5, 8.8): the last line a person said
// to it, the first line of the reply bound to that line's turn, and where between the two it is.
// The box's strip draws it from the session's row, so the log's fold keeps it and nothing reads a
// transcript for it.
//
// Invariants:
// - Only a person's `message.received` begins one. A turn by an agent or the platform (a digest, a
//   hand-on, a follow turn) never replaces `input` and never fills `reply`.
// - `reply` is the first line of the first top-level assistant text of that turn after the line. For a
//   line steered into a running turn that is the text after the turn read it (`turn.steered`); a steered
//   line the turn ends without reading moves, with the exchange, to the turn that takes it.
// - The fold tells it from the journal alone (`received`, `working`, `replied`, `failed`). What the
//   journal does not have yet, a line waiting in the inbox or one the host refused, the SessionLog lays
//   over it when it builds the summary (`waitingExchange`): `received`, `starting`, `failed`.

import type { ApiEvent, SessionStatus, Turn } from "../../api-objects/objects.js";
import { byOfActor } from "./event-data.js";
import type { FoldState, PendingMessage } from "./fold-state.js";

/** As the SDK's `LastExchange` (sdks/typescript/src/computer/feed-rows.ts). */
export interface LastExchange {
  turnId: string;
  /** The last input a person authored: its first 300 characters, on one line. */
  input: string;
  /** That person (`user:<id>`). */
  by: string;
  /** The first line of the first assistant text after it, at most 300 characters. */
  reply: string | null;
  /**
   * received: the log accepted the input. starting: a machine is being claimed or woken.
   * working: the turn runs. replied: the first assistant text exists. failed: the turn failed, or the
   * host refused the line.
   */
  state: "received" | "starting" | "working" | "replied" | "failed";
}

export const EXCHANGE_CHARS = 300;

/** At most EXCHANGE_CHARS characters, never half a surrogate pair. */
function cut(text: string): string {
  if (text.length <= EXCHANGE_CHARS) return text;
  const last = text.charCodeAt(EXCHANGE_CHARS - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? EXCHANGE_CHARS - 1 : EXCHANGE_CHARS);
}

/** A person's input as the strip shows it: on one line, its first 300 characters. */
export const exchangeInput = (input: string): string => cut(input.replace(/\s+/g, " ").trim());

/** The first line of a text that has any words, at most 300 characters; null when it has none. */
export function firstLine(text: string | null): string | null {
  if (text === null) return null;
  for (const line of text.split(/\r?\n/)) {
    const words = line.trim();
    if (words) return cut(words);
  }
  return null;
}

/** Whether a `by` names a person (spec 34.1), not an agent, a rule or the platform. */
export const isPersonBy = (by: string | null): by is string => by !== null && by.startsWith("user:");

/**
 * `message.received`: a person's line begins a new exchange. `into`: the turn a steered line joined;
 * absent for a line that made its own turn.
 */
export function exchangeReceived(state: FoldState, event: ApiEvent, input: string, into?: Turn): void {
  const by = byOfActor(event.actor);
  if (!isPersonBy(by) || !event.turnId) return;
  const running = into !== undefined && (into.status === "running" || into.status === "cancelling");
  state.lastExchange = { turnId: event.turnId, input: exchangeInput(input), by, reply: null, state: running ? "working" : "received" };
  state.exchangeSteerSeq = into ? event.seq : null;
}

/** `turn.steered`: the turn read the steered message `read` (the one the fold takes off `pending`), so text after it answers it. */
export function exchangeSteerRead(state: FoldState, read: PendingMessage | undefined): void {
  if (state.exchangeSteerSeq != null && read?.seq === state.exchangeSteerSeq) state.exchangeSteerSeq = null;
}

/** A steered line its turn ended without reading starts turn `turnId`: the exchange goes with it. */
export function exchangeAdopted(state: FoldState, orphan: PendingMessage, turnId: string): void {
  const exchange = state.lastExchange;
  if (!exchange || state.exchangeSteerSeq == null || orphan.seq !== state.exchangeSteerSeq) return;
  state.lastExchange = { ...exchange, turnId, reply: null, state: "received" };
  state.exchangeSteerSeq = null;
}

/** The exchange when `turnId` is its turn and the line is the turn's own or was read by it; else null. */
function bound(state: FoldState, turnId: string | null): LastExchange | null {
  const exchange = state.lastExchange;
  return exchange && turnId !== null && exchange.turnId === turnId && state.exchangeSteerSeq == null ? exchange : null;
}

/** `turn.started`: the line's turn runs. */
export function exchangeStarted(state: FoldState, turnId: string): void {
  const exchange = bound(state, turnId);
  if (exchange && (exchange.state === "received" || exchange.state === "starting")) state.lastExchange = { ...exchange, state: "working" };
}

/** A top-level assistant text of `turnId` (`message.completed`, or the text a `turn.completed` carries): the first one is the reply. */
export function exchangeText(state: FoldState, turnId: string | null, text: string | null): void {
  const exchange = bound(state, turnId);
  if (!exchange || exchange.reply !== null || exchange.state === "failed") return;
  const reply = firstLine(text);
  if (reply !== null) state.lastExchange = { ...exchange, reply, state: "replied" };
}

/** `turn.failed`: the line's turn failed; a reply it gave before stays. */
export function exchangeFailed(state: FoldState, turnId: string): void {
  const exchange = bound(state, turnId);
  if (exchange) state.lastExchange = { ...exchange, state: "failed" };
}

/**
 * The exchange of a person's turn the journal does not have: one that waits in the inbox (`starting`
 * when the session has no running machine to take it: never started, starting or suspended; else
 * `received`), or one the host refused (`failed`; the words stay).
 */
export function waitingExchange(entry: { id: string; by: string; input: string; refused: boolean }, status: SessionStatus | null): LastExchange {
  const asleep = status === null || status === "suspended" || status === "starting";
  return { turnId: entry.id, input: exchangeInput(entry.input), by: entry.by, reply: null, state: entry.refused ? "failed" : asleep ? "starting" : "received" };
}
