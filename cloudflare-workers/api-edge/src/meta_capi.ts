// Meta Conversions API: the server-side copy of the Meta Pixel's conversion
// events, so a Meta ad campaign can optimize for signups and revenue that a
// browser (ad blockers, Chromium's tracking protection) would not report.
//
//   CompleteRegistration  a browser signup (recordSignupAttribution), sent
//                         with the callback request's IP and user agent
//   Purchase              billing.plan_changed onto a paid plan, and
//                         billing.credits_purchased (emitBillingEvent)
//   AgentConnected        a coding agent connected in setup, reported by the
//                         dashboard (onboarding_handoff.ts); a custom event,
//                         one per org, matched on the signup's click ids so a
//                         setup finished on a laptop credits the phone's ad
//
// The web app's Pixel (web/src/lib/meta-pixel.ts) fires the same Purchase with
// the same event id, so Meta counts each once. Off unless META_CAPI_TOKEN is
// set. Never throws, one bounded attempt, like the other billing sinks.
//
// Data policy (work 054): no email, ever. Matching rests on Meta's own click
// and browser ids (fbc, fbp), the signup's user agent, and a SHA-256 of our
// user id as external_id. Values are list prices, not card charges.

import { promoByID } from "./promo_claims";

export interface MetaCapiEnv {
  META_CAPI_TOKEN?: string;
  /** Defaults to the opencomputer.dev Pixel. */
  META_PIXEL_ID?: string;
  /** Routes events to Events Manager's Test events tab instead of the ad set. */
  META_TEST_EVENT_CODE?: string;
}

// OPENCOMPUTER_DB comes from the caller's env, as in slack_alerts.ts.
type MetaDBEnv = MetaCapiEnv & { OPENCOMPUTER_DB?: D1Database };

export const DEFAULT_META_PIXEL_ID = "1692290152295042";
const GRAPH_URL = "https://graph.facebook.com/v24.0";
const POST_TIMEOUT_MS = 2_000;
const APP_URL = "https://app.opencomputer.dev";
// Catalog monthly prices (billing_onramp.ts); a promo's own price wins.
const PLAN_PRICE_USD: Record<string, number> = { pro: 20, max: 200 };

export interface MetaUserData {
  externalId: string;
  fbc?: string | null;
  fbp?: string | null;
  userAgent?: string | null;
  ip?: string | null;
}

export interface MetaEvent {
  name: "CompleteRegistration" | "Purchase" | "AgentConnected";
  id: string;
  timeSec: number;
  sourceUrl: string;
  user: MetaUserData;
  value?: number;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Meta's `fbc` for a click id first seen at `firstSeenSec`: fb.1.<ms>.<fbclid>. */
export function fbcFromClick(fbclid: string | null | undefined, firstSeenSec: number | null | undefined): string | null {
  if (!fbclid) return null;
  return `fb.1.${(firstSeenSec ?? Math.floor(Date.now() / 1000)) * 1000}.${fbclid}`;
}

/** The Graph API body for one event. */
export async function metaEventBody(event: MetaEvent, testCode?: string): Promise<Record<string, unknown>> {
  const user: Record<string, unknown> = { external_id: [await sha256Hex(event.user.externalId)] };
  if (event.user.fbc) user.fbc = event.user.fbc;
  if (event.user.fbp) user.fbp = event.user.fbp;
  if (event.user.userAgent) user.client_user_agent = event.user.userAgent;
  if (event.user.ip) user.client_ip_address = event.user.ip;
  return {
    data: [
      {
        event_name: event.name,
        event_time: event.timeSec,
        event_id: event.id,
        action_source: "website",
        event_source_url: event.sourceUrl,
        user_data: user,
        ...(event.value != null ? { custom_data: { value: event.value, currency: "USD" } } : {}),
      },
    ],
    ...(testCode ? { test_event_code: testCode } : {}),
  };
}

export async function sendMetaEvent(env: MetaCapiEnv, event: MetaEvent): Promise<void> {
  const token = env.META_CAPI_TOKEN?.trim();
  if (!token) return;
  try {
    const pixel = env.META_PIXEL_ID?.trim() || DEFAULT_META_PIXEL_ID;
    const res = await fetch(`${GRAPH_URL}/${pixel}/events?access_token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(await metaEventBody(event, env.META_TEST_EVENT_CODE?.trim() || undefined)),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!res.ok) console.error(`meta capi: ${event.name} ${event.id} -> ${res.status}`);
    await res.body?.cancel().catch(() => {});
  } catch {
    // Telemetry never fails the path that asked.
  }
}

/** The Purchase event id the web app's Pixel uses too: one per org and plan. */
export function planPurchaseEventId(orgId: string, plan: string): string {
  return `purchase:${orgId}:${plan}`;
}

/** The price of a new paid plan, the promo's when the org came in on one. */
export function planPurchaseValue(plan: string, promo: string | null | undefined): number | undefined {
  return promoByID(promo)?.plans[plan as "pro" | "max"]?.price ?? PLAN_PRICE_USD[plan];
}

/**
 * The Purchase a billing funnel event stands for, if any: a move onto a paid
 * plan (trial converted or upgrade), or a credit purchase.
 */
export function purchaseForBillingEvent(
  name: string,
  orgId: string,
  data: Record<string, string | number | boolean | null>,
  nowMs = Date.now(),
): { id: string; value?: number } | null {
  if (name === "billing.plan_changed") {
    if (data.kind !== "trial_converted" && data.kind !== "upgrade") return null;
    const plan = String(data.to);
    if (!(plan in PLAN_PRICE_USD)) return null;
    return { id: planPurchaseEventId(orgId, plan), value: planPurchaseValue(plan, data.promo as string | null) };
  }
  if (name === "billing.credits_purchased") {
    const amount = Number(data.amount);
    return { id: `credits:${orgId}:${nowMs}`, ...(Number.isFinite(amount) && amount > 0 ? { value: amount } : {}) };
  }
  return null;
}

interface StoredMatch {
  user_id: string;
  fbclid: string | null;
  first_seen_at: number | null;
  fbc: string | null;
  fbp: string | null;
  user_agent: string | null;
}

/** The org owner's stored signup match keys; just the owner id when there are none. */
async function ownerMatch(db: D1Database | undefined, orgId: string, userId?: string): Promise<MetaUserData> {
  const fallback = { externalId: userId ?? `org:${orgId}` };
  if (!db) return fallback;
  try {
    const row = await db
      .prepare(
        `SELECT a.user_id, a.fbclid, a.first_seen_at, a.fbc, a.fbp, a.user_agent
           FROM orgs o JOIN signup_attribution a ON a.user_id = COALESCE(?2, o.owner_user_id)
          WHERE o.id = ?1`,
      )
      .bind(orgId, userId ?? null)
      .first<StoredMatch>();
    if (!row) return fallback;
    return {
      externalId: row.user_id,
      fbc: row.fbc ?? fbcFromClick(row.fbclid, row.first_seen_at),
      fbp: row.fbp,
      userAgent: row.user_agent,
    };
  } catch {
    return fallback;
  }
}

/** emitBillingEvent's Meta sink: a Purchase for the events that are one. */
export async function metaForBillingEvent(
  env: MetaDBEnv,
  name: string,
  event: { orgId: string; userId?: string; data: Record<string, string | number | boolean | null> },
): Promise<void> {
  if (!env.META_CAPI_TOKEN?.trim()) return;
  const now = Date.now();
  const purchase = purchaseForBillingEvent(name, event.orgId, event.data, now);
  if (!purchase) return;
  await sendMetaEvent(env, {
    name: "Purchase",
    id: purchase.id,
    timeSec: Math.floor(now / 1000),
    sourceUrl: `${APP_URL}/billing`,
    user: await ownerMatch(env.OPENCOMPUTER_DB, event.orgId, event.userId),
    value: purchase.value,
  });
}

/** The AgentConnected event id the web app's Pixel uses too: one per org. */
export function agentConnectedEventId(orgId: string): string {
  return `agent_connected:${orgId}`;
}

/** Setup's agent connected: an AgentConnected for the org, matched on its owner's signup. */
export async function metaForAgentConnected(env: MetaDBEnv, orgId: string, userId: string): Promise<void> {
  if (!env.META_CAPI_TOKEN?.trim()) return;
  await sendMetaEvent(env, {
    name: "AgentConnected",
    id: agentConnectedEventId(orgId),
    timeSec: Math.floor(Date.now() / 1000),
    sourceUrl: `${APP_URL}/`,
    user: await ownerMatch(env.OPENCOMPUTER_DB, orgId, userId),
  });
}
