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
import type { ThreadWriterBinder } from "./contract.js";

/**
 * The id of the writer of `session` in the thread named `key`. Safe to call again at any time, also while another claim
 * is out: every claim for the session that answers an id answers the same one.
 *
 * Null: the session does not hold the thread now, and nothing was stored. That is for good when it is deleted, or when
 * another session took the thread first. It is not when the turn came from elsewhere (the app) while a message was still
 * starting the session: Org knows the thread before the Slack object records it. A turn that came by Slack never sees
 * that, as the thread is recorded before its message is accepted. So a null is asked again a few times within the turn,
 * as is a throw: none could be made, or the Slack object did not answer.
 */
export async function claimThreadWriter(env: ActorEnv, slack: ThreadWriterBinder, key: string, session: string, emit: Emitter): Promise<string | null> {
  const began = Date.now();
  const wanted = await cityHere(env);
  const { id, city, made } = await madeIn(wanted, () => newThreadWriter(env));
  const kept = await slack.threadWriter(key, session, id);
  emit("thread.writer_claimed", {
    session_id: session,
    kept: kept === id ? "claimed" : kept ? "had_one" : "none",
    ...(wanted ? { wanted } : {}),
    ...(city ? { city, same_city: city === wanted } : {}),
    made,
    duration_ms: Date.now() - began,
  });
  return kept;
}
