// Setup on a phone (Meta ads land people on their phones, and step 1 needs a
// terminal): the dashboard asks for a link to finish on a computer, sent as a
// Loops event whose loop holds the email's copy. Once an agent connects, on
// whatever device, the dashboard reports it and Meta gets AgentConnected,
// matched on the signup's click ids, so the phone's ad gets the credit.

import { sendLoopsEvent, type LoopsEnv } from "./loops";
import { metaForAgentConnected, type MetaCapiEnv } from "./meta_capi";

export interface OnboardingHandoffEnv extends LoopsEnv, MetaCapiEnv {
  OPENCOMPUTER_DB: D1Database;
}

interface HandoffCaller {
  orgID: string;
  userID: string;
}

// Where the email sends them: the app, which signs them in and opens setup
// where they left it.
export const DESKTOP_LINK = "https://app.opencomputer.dev/";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/**
 * POST /api/dashboard/onboarding/desktop-link: emails the signed-in person a
 * link to finish setup on a computer. At most one email a person a day (the
 * Loops idempotency key); `sent` is false when Loops is off or refused it.
 */
export async function handleDesktopLink(env: OnboardingHandoffEnv, caller: HandoffCaller): Promise<Response> {
  const user = await env.OPENCOMPUTER_DB.prepare(`SELECT email FROM users WHERE id = ?1`)
    .bind(caller.userID)
    .first<{ email: string | null }>();
  if (!user?.email) return json({ sent: false }, 404);
  const day = new Date().toISOString().slice(0, 10);
  const sent = await sendLoopsEvent(env, { email: user.email, userId: caller.userID }, "desktop_link_requested", {
    idempotencyKey: `${caller.userID}:desktop_link:${day}`,
    eventProperties: { link: DESKTOP_LINK },
  });
  return json({ sent });
}

/**
 * POST /api/dashboard/onboarding/agent-connected: setup saw a coding agent
 * connect. Meta dedupes on the event id, one per org, so a repeat is harmless.
 */
export async function handleAgentConnected(env: OnboardingHandoffEnv, caller: HandoffCaller): Promise<Response> {
  await metaForAgentConnected(env, caller.orgID, caller.userID);
  return new Response(null, { status: 204 });
}
