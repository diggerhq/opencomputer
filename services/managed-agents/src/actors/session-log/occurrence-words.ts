// What an occurrence says, for Org's feed of a bot (design 028 6.2): the words wait in `occ_pending` with their
// occurrence until Org holds them, so the feed never reads a journal that may have spilled to R2 or moved on.

import type { ApiEvent } from "../../api-objects/objects.js";
import { FEED_TEXT_CHARS, type SummaryOccurrence } from "../org/contract.js";
import { obj, str } from "./event-data.js";
import type { FoldState, FoldStore } from "./fold-state.js";
import { personIn } from "./turn-cause.js";

export type OccurrenceWords = Required<Pick<SummaryOccurrence, "text" | "truncated" | "messageId" | "personIn" | "ask" | "error">>;

const NONE: OccurrenceWords = { text: null, truncated: null, messageId: null, personIn: null, ask: null, error: null };
const TURN_ENDS: ReadonlySet<string> = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);

/** What of a failure's message the feed carries. */
const ERROR_CHARS = 2_000;

function cut(text: string | null): Pick<OccurrenceWords, "text" | "truncated"> {
  if (text === null) return { text: null, truncated: null };
  return text.length > FEED_TEXT_CHARS ? { text: text.slice(0, FEED_TEXT_CHARS), truncated: 1 } : { text, truncated: 0 };
}

/**
 * The words of one occurrence, read right after `event` was folded into `state` and `store`: who is in a turn is as
 * its end found it, before a later event of the same append moves an unread message to the turn after.
 */
export function occurrenceWords(state: FoldState, store: FoldStore, event: ApiEvent): OccurrenceWords {
  const data = obj(event.data);
  if (event.type === "message.received") {
    // A message that starts a turn has its turn's id, which is the id its sender was answered with; one that joins a
    // running turn names its own. A writer that names none (a reply typed into an ask) is known by its event.
    const own = str(data.messageId) ?? (str(data.delivery) === "steered" ? event.id : event.turnId);
    return { ...NONE, ...cut(str(data.input)), messageId: own ?? event.id };
  }
  if (event.type === "message.withdrawn") return { ...NONE, messageId: str(data.messageId) };
  if (TURN_ENDS.has(event.type)) {
    const turn = event.turnId ? store.turn(event.turnId)?.turn : undefined;
    // A turn the log holds no record of has nobody known to be in it.
    const failed = event.type === "turn.failed" ? obj(data.error) : null;
    // A failure's code and message, which a turn's record keeps in two places and the feed states as one.
    const error = failed ? JSON.stringify({ code: str(failed.code) ?? "agent_failed", message: (str(failed.message) ?? "").slice(0, ERROR_CHARS) }) : null;
    return { ...NONE, ...cut(str(data.text)), personIn: Number(turn !== undefined && personIn(state, turn)), error };
  }
  if (event.type === "ask.opened" || event.type === "ask.closed") {
    const id = str(obj(data.ask).id);
    const ask = id === null ? undefined : store.ask(id)?.ask;
    if (!ask) return NONE;
    const whole = JSON.stringify(ask);
    // One whose content is too long to carry goes without it; the whole is in the journal.
    if (whole.length <= FEED_TEXT_CHARS) return { ...NONE, ask: whole, truncated: 0 };
    return { ...NONE, ask: JSON.stringify({ ...ask, answer: null, approval: null, question: null, secret: null }), truncated: 1 };
  }
  return NONE;
}

/** The columns of `occ_pending` after `said`, in order. */
export const wordsRow = (w: OccurrenceWords): [string | null, number | null, string | null, number | null, string | null, string | null] => [w.text, w.truncated, w.messageId, w.personIn, w.ask, w.error];

/** The first occurrences whose words together are within `chars`: one at least, so a long one still goes. */
export function withinWords<T extends Pick<SummaryOccurrence, "text" | "ask">>(waiting: T[], chars: number): T[] {
  let total = 0;
  for (let i = 0; i < waiting.length; i++) {
    total += (waiting[i]!.text?.length ?? 0) + (waiting[i]!.ask?.length ?? 0);
    if (total > chars && i > 0) return waiting.slice(0, i);
  }
  return waiting;
}
