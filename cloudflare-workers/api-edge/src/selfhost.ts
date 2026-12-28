// The single-VM self-hosted gateway (selfhost/gateway). serve.mjs runs this Worker under
// Miniflare next to managed-agents, with SELFHOST="1". There is no billing: no Autumn, Stripe or
// OpenRouter provisioning, no credit gate and no billing crons. There is one organization,
// SELFHOST_ORG_ID, the gateway's GATEWAY_ORG, which the host dials. The WorkOS app and the
// owner's email come from /setup, through managed-agents' SelfhostSignIn entrypoint.

import { FAVICON_LINK, LOGO_SVG, STYLE } from "./selfhost_style";

export interface SelfhostSignIn {
  clientId: string;
  apiKey: string;
  ownerEmail: string | null;
}

export interface SelfhostEnv {
  SELFHOST?: string;
  SELFHOST_ORG_ID?: string;
  SELFHOST_OWNER_EMAIL?: string | null;
  /** The public https origin (serve.mjs), for the sign-out's return. */
  PUBLIC_URL?: string;
  /** managed-agents' SelfhostSignIn entrypoint (service binding). */
  SELFHOST_SETUP?: { signIn(): Promise<SelfhostSignIn | null> };
}

export function isSelfhost(env: SelfhostEnv): boolean {
  return env.SELFHOST === "1";
}

/** The env with /setup's WorkOS app and owner email; empty WorkOS values until /setup has them. */
export async function withSelfhostSignIn<E extends SelfhostEnv & { WORKOS_CLIENT_ID: string; WORKOS_API_KEY: string }>(
  env: E,
): Promise<E> {
  const signIn = (await env.SELFHOST_SETUP?.signIn().catch((err) => {
    console.error("selfhost: reading the sign-in settings failed", err);
    return null;
  })) ?? null;
  return {
    ...env,
    WORKOS_CLIENT_ID: signIn?.clientId ?? "",
    WORKOS_API_KEY: signIn?.apiKey ?? "",
    SELFHOST_OWNER_EMAIL: signIn?.ownerEmail ?? null,
  };
}

/** Answers /auth/login until /setup has the WorkOS app. */
export function signInNotConfigured(): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>OpenComputer</title><p>Sign-in isn't set up yet. The operator adds the WorkOS app in <a href="/setup">/setup</a>.</p>`,
    { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

/** A person who is neither the owner nor invited. */
export class SelfhostNotInvited extends Error {
  constructor() {
    super("not invited to this self-hosted OpenComputer");
  }
}

/** Where the not-invited page's buttons post: ends the WorkOS session, then a fresh sign-in. */
export const SWITCH_ACCOUNT_PATH = "/auth/switch-account";
/** The refused sign-in's WorkOS session id, kept for SWITCH_ACCOUNT_PATH (no oc_session was minted). */
const REFUSED_SID_COOKIE = "oc_refused_sid";
const SESSION_COOKIE = "oc_session";

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // No script and no fetches; the forms post here, and SWITCH_ACCOUNT_PATH redirects to WorkOS.
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self' https://api.workos.com; base-uri 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
};

/**
 * A person who is neither the owner nor invited. Their WorkOS session is still alive, so a plain
 * link to /auth/login would sign them straight back in as the same account: both buttons post to
 * SWITCH_ACCOUNT_PATH, which ends it first. `workosSessionId` is the `sid` of the code exchange.
 */
export function notInvitedPage(workosSessionId?: string): Response {
  const headers = new Headers(PAGE_HEADERS);
  if (workosSessionId && /^[A-Za-z0-9_-]{1,128}$/.test(workosSessionId)) {
    headers.append("set-cookie", `${REFUSED_SID_COOKIE}=${workosSessionId}; HttpOnly; Secure; SameSite=Lax; Path=/auth; Max-Age=900`);
  }
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Not a member · OpenComputer</title>${FAVICON_LINK}<style>${STYLE}</style>
<body><main class="wrap"><div class="top">${LOGO_SVG}<span class="wordmark">opencomputer</span></div>
<div class="card"><h1>You aren't a member of this OpenComputer</h1>
<p class="muted">Ask its owner to invite the email you signed in with, then sign in again. Or sign in with a different account.</p>
<div class="actions">
<form method="post" action="${SWITCH_ACCOUNT_PATH}"><button type="submit">Use a different account</button></form>
<form method="post" action="${SWITCH_ACCOUNT_PATH}"><button type="submit" class="outline">Sign in again</button></form>
</div></div></main></body></html>`;
  return new Response(html, { status: 403, headers });
}

/** The gateway's public origin: PUBLIC_URL when serve.mjs sets it, else the request's (the router gives it PUBLIC_URL's scheme). */
export function selfhostOrigin(env: SelfhostEnv, reqURL: URL): string {
  try {
    if (env.PUBLIC_URL) return new URL(env.PUBLIC_URL).origin;
  } catch {
    console.error("selfhost: PUBLIC_URL is not a URL; using the request's origin");
  }
  return reqURL.origin;
}

/**
 * POST SWITCH_ACCOUNT_PATH: clears our cookies and ends the refused sign-in's WorkOS session,
 * which WorkOS follows to `<origin>/auth/login?prompt=login`, a fresh sign-in where another
 * account can be chosen. The destination is fixed, never taken from the request: no open redirect.
 */
export function switchAccount(req: Request, env: SelfhostEnv): Response {
  const loginURL = `${selfhostOrigin(env, new URL(req.url))}/auth/login?prompt=login`;
  const sid = (req.headers.get("cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${REFUSED_SID_COOKIE}=([A-Za-z0-9_-]{1,128})(?:;|$)`))?.[1];
  let location = loginURL;
  if (sid) {
    const logout = new URL("https://api.workos.com/user_management/sessions/logout");
    logout.searchParams.set("session_id", sid);
    logout.searchParams.set("return_to", loginURL);
    location = logout.toString();
  }
  const headers = new Headers({ location, "cache-control": "no-store" });
  headers.append("set-cookie", `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`);
  headers.append("set-cookie", `${REFUSED_SID_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/auth; Max-Age=0`);
  return new Response(null, { status: 303, headers });
}

type Db = { OPENCOMPUTER_DB: D1Database };

/**
 * Before a sign-in picks its organization: creates the one organization on first use and makes
 * the owner's email its owner. Invitations are redeemed by the caller afterwards, as hosted.
 */
export async function ensureSelfhostOrg(env: SelfhostEnv & Db, userID: string, email: string, nowSec: number): Promise<void> {
  const org = env.SELFHOST_ORG_ID;
  if (!org) throw new Error("SELFHOST_ORG_ID is not set");
  await env.OPENCOMPUTER_DB.prepare(
    `INSERT INTO orgs (id, name, slug, plan, home_cell, is_personal, billing_provider, created_at, updated_at)
     VALUES (?1, 'OpenComputer', ?1, 'free', '', 0, 'legacy', ?2, ?2)
     ON CONFLICT(id) DO NOTHING`,
  )
    .bind(org, nowSec)
    .run();
  const owner = env.SELFHOST_OWNER_EMAIL?.trim().toLowerCase();
  if (!owner || owner !== email.trim().toLowerCase()) return;
  await env.OPENCOMPUTER_DB.batch([
    env.OPENCOMPUTER_DB.prepare(
      `INSERT INTO org_memberships (org_id, user_id, role, created_at) VALUES (?1, ?2, 'owner', ?3)
       ON CONFLICT(org_id, user_id) DO UPDATE SET role = 'owner'`,
    ).bind(org, userID, nowSec),
    env.OPENCOMPUTER_DB.prepare(`UPDATE orgs SET owner_user_id = ?1, updated_at = ?2 WHERE id = ?3`).bind(userID, nowSec, org),
  ]);
}

/** Billing's routes, which answer 404 on the self-hosted gateway. */
export function selfhostBillingPath(path: string): boolean {
  const under = (prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
  return (
    under("/api/dashboard/billing") ||
    under("/api/billing") ||
    path.startsWith("/api/public/promo/") ||
    path === "/api/dashboard/github-star/claim" ||
    path === "/webhooks/stripe" ||
    path === "/webhooks/autumn" ||
    path.startsWith("/internal/autumn-") ||
    path === "/internal/run-autumn-meter" ||
    under("/internal/model-billing")
  );
}
