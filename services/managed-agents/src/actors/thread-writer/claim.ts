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
 * The id of the writer of `session` in the thread named `key`, or null when the session holds no such thread or is
 * deleted. Throws when none could be made or the Slack object did not answer. Either way: claim again at the next dispatch.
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
