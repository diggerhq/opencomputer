// What this Worker answers, or does before it forwards, for a session's key (design 031 3.2). managed agents' door
// judges every call that reaches it (services/managed-agents/src/edge/session-key-door.ts); what stops here, or acts
// first, would pass a published bot by. So for a route off the bot's list, this asks that door before anything else.
//
// A key that says its session is a person's thread is believed here as it is there (session_key.ts), and nothing is
// asked. Any other names a session and not whom it acts as, so the door is asked each time. An answer that is neither
// yes nor no refuses.

import { publishedMayCall } from "../../../services/managed-agents/src/auth/published-routes.js";
import { DEFAULT_MANAGED_AGENTS_API_URL, type ManagedAgentsCaller, type ManagedAgentsEnv, mintManagedAgentsAssertion } from "./managed_agents";

/** How long the door is waited for: it reads one row, and a person's own session waits with it. */
const ANSWER_MS = 10_000;

const MOUNT = /^\/api\/managed-agents(?:\/v1)?(?=\/)/;

/** The refusal, or null to go on. Null for every caller that is not a session. */
export async function sessionKeyRefusal(env: ManagedAgentsEnv, caller: ManagedAgentsCaller, method: string, path: string): Promise<Response | null> {
  if (!caller.sessionKey || caller.sessionPerson) return null;
  if (MOUNT.test(path) && publishedMayCall(method, path.replace(MOUNT, "/v1"))) return null;
  try {
    if (!env.OC_MANAGED_AGENTS_SECRET) throw new Error("no assertion secret");
    const base = (env.MANAGED_AGENTS_API_URL ?? DEFAULT_MANAGED_AGENTS_API_URL).replace(/\/+$/, "");
    // Any route off the list would do: the door refuses it to a bot, and to a session that acts as nobody.
    const answer = await fetch(`${base}/v1/me`, {
      headers: { "x-opencomputer-agent-token": await mintManagedAgentsAssertion(env.OC_MANAGED_AGENTS_SECRET, caller) },
      redirect: "manual",
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    if (answer.status === 403) return new Response(answer.body, { status: 403, headers: { "content-type": answer.headers.get("content-type") ?? "text/plain" } });
    // Yes is the identity asked for and nothing else: something in between may answer 200 too.
    if (answer.status === 200) {
      const identity = (await answer.json()) as { organizationId?: unknown } | null;
      if (identity?.organizationId === caller.orgID) return null;
      throw new Error("answered 200 without the caller's identity");
    }
    await answer.body?.cancel();
    throw new Error(`answered ${answer.status}`);
  } catch (error) {
    console.error(
      JSON.stringify({ level: "error", event: "session_door.unanswered", message: error instanceof Error ? error.message : String(error) }),
    );
    return Response.json({ error: { code: "unavailable", message: "This key's session could not be checked. Try again shortly." } }, { status: 503 });
  }
}
