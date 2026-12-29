// How a session gets the writer of its Slack thread (design 029, S6).
//
// The Computer claims one at a dispatch of a session whose row names none, beside the turn's start: nothing waits for it,
// and the writer catches up from the session's log. It makes one in its own city, because every delta goes from it to the
// writer, and offers it to the organization's Slack object, which keeps the first one offered for the session that holds
// the thread and answers that one. So the id a caller gets is the session's writer, and one that lost holds no id: it can
// neither open nor erase the winner's. What was made and not kept has stored nothing, and is never reached again.

import { cityHere, madeIn } from "../../deployment-region.js";
import type { Emitter } from "../../telemetry/log-emitter.js";
import { type ActorEnv, newThreadWriter } from "../addresses.js";
import { sessionKey } from "../../host-protocol/session-key.js";
import { slackKey } from "../org/conversations.js";
import type { SlackThread, ThreadWriterBinder } from "./contract.js";

/**
 * The id of the writer of `session` at `place`. Safe to call again at any time, also while another claim is out: every
 * claim for the session that answers an id answers the same one.
 *
 * Null is for good: the session is deleted, or another took the thread first. Everything that may yet become an id
 * throws, and is asked again within the turn: none could be made, the Slack object did not answer, or it has not
 * recorded the thread yet. The last is a turn that came from elsewhere (the app) while a message was still starting the
 * session, as Org knows the thread first; a turn that came by Slack is accepted only after the thread is recorded.
 */
export async function claimThreadWriter(env: ActorEnv, slack: ThreadWriterBinder, place: SlackThread, session: string, emit: Emitter): Promise<string | null> {
  const began = Date.now();
  const wanted = await cityHere(env);
  const { id, city, made } = await madeIn(wanted, () => newThreadWriter(env));
  const { team, channel, ts, bot } = place;
  // The main app's place is always a thread.
  const kept = bot === undefined ? await slack.threadWriter(sessionKey(team, channel, ts!), session, id) : await slack.threadWriter(slackKey({ team, channel, thread: ts }), session, id, bot);
  emit("thread.writer_claimed", {
    gateway_session_id: session,
    kept: kept === id ? "claimed" : kept ? "had_one" : "none",
    ...(wanted ? { wanted } : {}),
    ...(city ? { city, same_city: city === wanted } : {}),
    made,
    duration_ms: Date.now() - began,
  });
  return kept;
}
