// What a published bot's app says in Slack where the bot itself cannot (design 031, 6.4): a message it took that will
// not run, and a computer that is slow to start. And 👀, which goes when either is settled. The organization's own app
// says these in its own words (durable-object.ts `noticesOf`, billing-notices.ts).

import type { Sql } from "../../durable/sql.js";
import type { MachineState } from "../org/contract.js";
import type { MessageProgress } from "../session-log/contract.js";
import { oweEyes, oweNotice } from "./bot-events.js";
import { placeOf, tell } from "./bot-heard.js";
import { answered } from "./bot-readers.js";
import { marks } from "./marks.js";

const why = (code: string, origin: string): string =>
  code === "insufficient_credits"
    ? `This did not run: my organization has no OpenComputer credits left (or no active plan), and no Claude plan, ChatGPT plan or API key of its own can serve me now, nor a plan of my owner's. An admin or my owner can connect one here: ${origin}/managed-agents/connections. An admin can see to billing here: ${origin}/billing`
    : code === "model_refused"
      ? "This did not run: I have no model to run on. My owner can see why in OpenComputer."
      : code === "computer_unavailable"
        ? "This did not run: my computer could not be reached. Try again in a minute."
        : `This did not run (${code}).`;

const WAITS: Partial<Record<MachineState, string>> = {
  waking: "My computer is starting, which takes a minute or two. I'll answer when it is up.",
  provisioning: "My computer is being set up, which takes a few minutes the first time. I'll answer when it is up.",
  failed: "My computer could not start. Your message waits until it does.",
  parked: "My computer is offline. Your message waits until it is started again.",
};

const noCredits = (session: string): string => `credits:${session}:`;

/** What became of a bot's messages, in the caller's transaction. `ids`: its waiting messages by turn id. Told twice, it owes nothing more. */
export function became(tx: Sql, session: string, ids: ReadonlyMap<string, string>, said: MessageProgress[], origin: string): void {
  const place = placeOf(tx, session);
  if (!place) return;
  for (const one of said) {
    // A thread hears once that there are no credits, until a turn of that conversation runs. A message at the top level of a direct one has no thread that says it.
    const once = (code: string, id: string, under: string | null) => (code === "insufficient_credits" && under ? `${noCredits(session)}${under}` : `refused:${id}`);
    const say = (id: string, code: string, under: string | null) =>
      tell(tx, { ...place, place: once(code, id, under), ...(under ? { thread: under } : {}), text: why(code, origin) }, { group: session });
    if (one.is === "began") {
      const own = marks.under(tx, session, ids.get(one.turnId));
      // A turn that no message began, as one an answer in the app goes on with, is answered where the last was.
      tx.exec(`UPDATE bot_place SET turn = ?${own ? ", under = ?" : ""} WHERE session_id = ?`, one.turnId, ...(own ? [own.under] : []), session);
    } else if (one.is === "over" && one.refused) {
      const own = marks.under(tx, session, ids.get(one.id));
      if (own) say(one.id, one.refused, own.under);
    } else if (one.is === "ended") {
      const ran = tx.exec<{ under: string | null }>("SELECT under FROM bot_place WHERE session_id = ? AND turn = ?", session, one.turnId)[0];
      if (ran && one.refused) say(one.turnId, one.refused, ran.under);
      if (ran) tx.exec("UPDATE bot_place SET turn = NULL WHERE session_id = ?", session);
      // One that failed or was stopped may have said nothing: only a completed one counts as an answer.
      if (ran && !one.refused && !one.cut) {
        answered(tx, session);
        tx.exec("DELETE FROM bot_notices WHERE attempt = ? AND substr(place, 1, ?) = ?", place.attempt, noCredits(session).length, noCredits(session));
      }
    }
    const { on, off } = marks.apply(tx, session, ids, one);
    for (const ts of on) oweEyes(tx, { ...place, ts, on: true });
    for (const ts of off) oweEyes(tx, { ...place, ts, on: false });
  }
}

/** The computer changed while the bot's messages wait on it: said once a state, under the latest of them. In the caller's transaction. */
export function waitsForMachine(tx: Sql, session: string, state: MachineState): void {
  if (state === "ready") return marks.untold(tx, session);
  const place = placeOf(tx, session);
  const text = WAITS[state];
  if (!place || !text) return;
  const last = marks.tell(tx, session, state);
  if (last) oweNotice(tx, session, { ...place, place: `machine:${state}:${last.ts}`, ...(last.under ? { thread: last.under } : {}), text });
}
