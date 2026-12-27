// Autumn (useautumn.com) webhook handler — the edge projection of Autumn's
// authoritative billing state into D1, replacing the CreditAccount DO.
//
// Delivery is Svix. We verify the Svix signature, then follow the locked
// "re-check, not payload" design: the ONLY field we read from the body is
// data.customer_id (= our org id). We then GET the customer from Autumn and
// project the *authoritative* balance + plans into D1:
//   - orgs.is_halted / halted_at / halt_reason
//   - orgs.usage_plan / billing_warning
// The projection is all there is: the edge gates (the managed-agents credit
// gate among them) read D1. Halts are no longer dispatched to sandbox cells,
// and orgs.max_concurrent_sandboxes is no longer written (097 step 7.2).
//
// Event catalog (Svix): billing.updated, billing.auto_topup_succeeded,
// billing.auto_topup_failed, balances.limit_reached, balances.usage_alert_triggered.
// customer.products.updated is Deprecated and ignored. Because we always re-check,
// every event is handled uniformly — the type only decides whether we bother
// projecting at all. The payload is read beyond customer_id only for funnel
// events (billingWebhookEvents), never for the projection.

import { emitBillingEvent, type BillingEventName, type BillingEventsEnv } from "./billing_events";
import { notifyTrialEvent, syncLoopsPlan, trialReason, type LoopsEnv } from "./loops";
import { sendSlackAlert, trialEndedAlert } from "./slack_alerts";
import { activatePromoClaim } from "./promo_claims";
import { orgCampaign, orgPromo } from "./funnel_attribution";

// AutumnApiEnv is the minimal binding set for calling Autumn's REST API
// (GetCustomer / checkout). The dashboard handlers satisfy this without the
// webhook/dispatch secrets.
export interface AutumnApiEnv {
  AUTUMN_SECRET_KEY: string;
  AUTUMN_BASE_URL?: string;
}

// AutumnSyncEnv adds D1 — enough to project Autumn state without dispatching.
export interface AutumnSyncEnv extends AutumnApiEnv, BillingEventsEnv, LoopsEnv {
  OPENCOMPUTER_DB: D1Database;
}

// AutumnEnv adds the secrets needed to verify webhooks and internal triggers.
export interface AutumnEnv extends AutumnSyncEnv {
  EVENT_SECRET: string;
  AUTUMN_WEBHOOK_SECRET: string;
  AGENT_RUNTIME_USAGE_HMAC_SECRET?: string;
}

const DEFAULT_BASE_URL = "https://api.useautumn.com/v1";
const CREDITS_FEATURE_ID = "credits";
// Work-minute plans (trial, pro and max v2; serverless-agents-ws 086) carry a
// work_minutes balance; credit-based plans do not.
export const WORK_MINUTES_FEATURE_ID = "work_minutes";
const BYO_MODEL_SUBSCRIPTIONS_FEATURE_ID = "byo_model_subscriptions";
const AGENT_RUNTIME_FEATURE_ID = "agent_runtime_2gb_1vcpu";
// blue sends two overlapping measures of a managed session: one segment per
// settled turn (any runtime), and the microVM's lease, which also counts idle
// time. Work-minute plans pay for turns, credit plans for the lease. Computer
// segments use other close reasons and are billed on either plan.
const TURN_CLOSE_REASON = "turn_settled";
const LEASE_CLOSE_REASONS = new Set(["suspended", "terminated", "session_ended", "heartbeat_expired"]);
const SVIX_TOLERANCE_SEC = 300;

export type UsagePlan = "base" | "pro" | "max";

const USAGE_PLAN_RANK: Record<string, number> = { base: 0, pro: 1, max: 2 };

export function activeUsagePlan(customer: AutumnCustomer): UsagePlan {
  let plan: UsagePlan = "base";
  let rank = 0;
  for (const s of customer.subscriptions ?? []) {
    if (s.status && s.status !== "active") continue;
    const r = USAGE_PLAN_RANK[s.plan_id];
    if (r !== undefined && r >= rank) {
      rank = r;
      plan = s.plan_id as UsagePlan;
    }
  }
  return plan;
}

// Paid usage plans keep running managed agents on the open-weight fallback
// model once credits are exhausted; base orgs hard-stop and must upgrade.
export function isPaidUsagePlan(plan: string | null | undefined): boolean {
  return plan === "pro" || plan === "max";
}

const HANDLED_EVENTS = new Set([
  "billing.updated",
  "billing.auto_topup_succeeded",
  "billing.auto_topup_failed",
  "balances.limit_reached",
  "balances.usage_alert_triggered",
]);

export interface AutumnSubscription {
  plan_id: string;
  add_on: boolean;
  status: string;
  // Set when the subscription is cancelled at the period end.
  canceled_at?: number | null;
  current_period_end?: number | null;
}
export interface AutumnAutoTopup {
  feature_id: string;
  enabled: boolean;
  threshold: number;
  quantity: number;
  purchase_limit?: {
    interval: "hour" | "day" | "week" | "month";
    interval_count: number;
    limit: number;
  };
}
export interface AutumnCustomer {
  id: string;
  subscriptions?: AutumnSubscription[];
  // Completed one-off purchases. A `top_up` here means the customer has charged a
  // top-up — and since every top-up goes through the off-session flow
  // (autumnTopUpCharge), that's also when auto-recharge becomes armed. So it's our
  // "auto-recharge will fire" signal (Autumn exposes no payment-method field).
  purchases?: Array<{ plan_id: string }>;
  balances?: Record<string, AutumnBalance>;
  // Boolean features the customer's plans grant, by feature id.
  flags?: Record<string, unknown>;
  billing_controls?: { auto_topups?: AutumnAutoTopup[] };
}

export interface AutumnBalanceBreakdown {
  plan_id?: string | null;
  remaining?: number;
  reset?: {
    interval?: string;
    resets_at?: number | null;
  } | null;
}

export interface AutumnBalance {
  granted?: number;
  remaining?: number;
  next_reset_at?: number | null;
  breakdown?: AutumnBalanceBreakdown[];
  rollovers?: Array<{
    balance?: number;
    expires_at?: number | null;
  }>;
}

export interface AutumnCreditBalanceSummary {
  available: boolean;
  planRemaining: number;
  topupRemaining: number;
  otherRemaining: number;
  planResetsAt: number | null;
}

const PLAN_CREDIT_GRANTS: Record<string, number> = {
  base: 10,
  pro: 200,
  max: 2_000,
};

export function summarizeAutumnCreditBalance(
  customer: AutumnCustomer,
  usagePlan: string,
): AutumnCreditBalanceSummary {
  const balance = customer.balances?.[CREDITS_FEATURE_ID];
  const totalRemaining = Math.max(0, balance?.remaining ?? 0);
  const breakdown = balance?.breakdown;

  if (!breakdown?.length) {
    return {
      available: false,
      planRemaining: 0,
      topupRemaining: 0,
      otherRemaining: totalRemaining,
      planResetsAt: null,
    };
  }

  const planRows = breakdown.filter((row) => row.plan_id === usagePlan);
  const planGrant = PLAN_CREDIT_GRANTS[usagePlan] ?? 0;
  const rawPlanRemaining = planRows.reduce(
    (sum, row) => sum + Math.max(0, row.remaining ?? 0),
    0,
  );
  const rolloverRemaining = (balance?.rollovers ?? []).reduce(
    (sum, rollover) => sum + Math.max(0, rollover.balance ?? 0),
    0,
  );
  // Autumn includes rollover balances in the active entitlement's remaining
  // amount. Remove those explicit rollovers before labeling the monthly bucket.
  const planRemaining = Math.min(
    Math.max(0, rawPlanRemaining - rolloverRemaining),
    planGrant,
  );
  const topupRemaining = breakdown
    .filter((row) => row.plan_id === "top_up")
    .reduce((sum, row) => sum + Math.max(0, row.remaining ?? 0), 0);
  const resetCandidates = planRows
    .map((row) => row.reset?.resets_at)
    .filter(
      (value): value is number =>
        typeof value === "number" && Number.isFinite(value),
    );

  return {
    available: true,
    planRemaining,
    topupRemaining,
    otherRemaining: Math.max(0, totalRemaining - planRemaining - topupRemaining),
    planResetsAt:
      resetCandidates.length > 0
        ? Math.min(...resetCandidates)
        : balance?.next_reset_at ?? null,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// `afterProject` runs once the org is projected (index.ts: syncModelCaps, so an
// upgrade lifts the org's OpenRouter cap now). Its failure is logged, not retried:
// the model-meter cron pushes the same caps within 5 minutes.
export async function autumnWebhook(
  req: Request,
  env: AutumnEnv,
  afterProject?: (orgID: string) => Promise<void>,
): Promise<Response> {
  const rawBody = await req.text();

  if (!env.AUTUMN_WEBHOOK_SECRET) {
    console.error("autumn-webhook: AUTUMN_WEBHOOK_SECRET unset — rejecting");
    return json({ error: "webhook not configured" }, 503);
  }
  if (!(await verifySvix(env.AUTUMN_WEBHOOK_SECRET, req.headers, rawBody))) {
    return json({ error: "signature mismatch" }, 401);
  }

  let evt: AutumnWebhookPayload;
  try {
    evt = JSON.parse(rawBody);
  } catch {
    return json({ error: "bad json" }, 400);
  }

  const type = evt.type ?? "";
  const orgID = evt.data?.customer_id;
  // Ack-and-ignore unknown/deprecated events so Svix doesn't retry them.
  if (!HANDLED_EVENTS.has(type) || !orgID) {
    return json({ ok: true, ignored: type });
  }

  // Past-due state first, so a projection that ends the plan can tell a lapse
  // from a cancel.
  const pastDue = pastDueChanges(evt);
  try {
    if (pastDue.length) await recordPastDue(env, orgID, pastDue[pastDue.length - 1].pastDue);
    await projectOrg(env, orgID);
  } catch (err) {
    // 5xx → Svix retries with backoff (the Go reconciler is the longer backstop).
    console.error(`autumn-webhook: project ${orgID} (${type}) failed`, err);
    return json({ error: "projection failed" }, 502);
  }
  await emitWebhookEventsOnce(env, req.headers.get("svix-id"), orgID, billingWebhookEvents(evt));
  await afterProject?.(orgID).catch((err) => console.error(`autumn-webhook: after-project ${orgID} (${type}) failed`, err));
  return json({ ok: true, type, org_id: orgID });
}

// The webhook fields the funnel events read (docs.useautumn.com/documentation/webhooks).
interface AutumnPlanChange {
  action?: string; // activated | scheduled | updated | expired
  subscription?: { plan_id?: string; past_due?: boolean };
  previous_attributes?: { past_due?: boolean } | null;
}
interface AutumnWebhookPayload {
  type?: string;
  data?: {
    customer_id?: string;
    plan_changes?: AutumnPlanChange[];
    quantity_granted?: number;
    reason?: string;
  };
}

// The subscriptions whose past_due flag flipped in a billing.updated webhook.
function pastDueChanges(evt: AutumnWebhookPayload): Array<{ plan: string | null; pastDue: boolean }> {
  if (evt.type !== "billing.updated") return [];
  return (evt.data?.plan_changes ?? []).flatMap((c) => {
    const was = c.previous_attributes?.past_due;
    const now = c.subscription?.past_due;
    if (was === undefined || now === undefined || was === now) return [];
    return [{ plan: c.subscription?.plan_id ?? null, pastDue: now }];
  });
}

async function recordPastDue(env: AutumnSyncEnv, orgID: string, pastDue: boolean): Promise<void> {
  await env.OPENCOMPUTER_DB.prepare(
    "UPDATE orgs SET payment_past_due_at = CASE WHEN ?1 THEN COALESCE(payment_past_due_at, ?2) ELSE NULL END WHERE id = ?3",
  )
    .bind(pastDue ? 1 : 0, Math.floor(Date.now() / 1000), orgID)
    .run();
}

// Svix can deliver a message more than once, even after a 2xx, so a delivery's
// events are sent only by the first one to record its svix-id. Sent after the
// projection, so a 5xx retry still gets its turn.
async function emitWebhookEventsOnce(
  env: AutumnEnv,
  svixID: string | null,
  orgID: string,
  events: ReturnType<typeof billingWebhookEvents>,
): Promise<void> {
  if (!events.length || !svixID) return;
  try {
    const first = await env.OPENCOMPUTER_DB.prepare(
      "INSERT OR IGNORE INTO autumn_webhook_deliveries (svix_id, received_at) VALUES (?1, ?2)",
    )
      .bind(svixID, Math.floor(Date.now() / 1000))
      .run();
    if (first.meta?.changes !== 1) return;
  } catch (err) {
    console.error(`autumn-webhook: dedupe ${svixID} failed; events not sent`, err);
    return;
  }
  for (const e of events) await emitBillingEvent(env, e.name, { orgId: orgID, data: e.data });
}

// billingWebhookEvents maps one Autumn webhook to its funnel events. Plan changes
// are not here: syncAutumnToD1 emits those, since checkout-return can project a
// new plan before its webhook arrives. Autumn reports no retry count, so
// payment_failed carries no `attempt`.
export function billingWebhookEvents(
  evt: AutumnWebhookPayload,
): Array<{ name: BillingEventName; data: Record<string, string | number | boolean | null> }> {
  const d = evt.data ?? {};
  switch (evt.type) {
    case "billing.auto_topup_succeeded":
      return [{ name: "billing.credits_purchased", data: { amount: d.quantity_granted ?? null, auto: true } }];
    case "billing.auto_topup_failed":
      return [{ name: "billing.payment_failed", data: { plan: "top_up", reason: d.reason ?? null } }];
    case "billing.updated":
      return pastDueChanges(evt).map((c) => ({
        name: c.pastDue ? ("billing.payment_failed" as const) : ("billing.payment_recovered" as const),
        data: { plan: c.plan },
      }));
    default:
      return [];
  }
}

// planChangeKind names a usage-plan transition for billing.plan_changed. `base`
// is "no paid plan" (the trial, or a pre-launch free org) until step 5 names it.
// A paid plan that ends while past due (orgs.payment_past_due_at) lapsed.
export function planChangeKind(from: UsagePlan, to: UsagePlan, lapsed: boolean): string {
  if (from === "base") return "trial_converted";
  if (to === "base") return lapsed ? "lapsed" : "cancel";
  return USAGE_PLAN_RANK[to] > USAGE_PLAN_RANK[from] ? "upgrade" : "downgrade";
}

// autumnProjectInternal is the internal trigger for the SAME re-check+project
// logic, behind the in-house EVENT_SECRET HMAC ({ts}.{body}). The Go reconciler
// POSTs this so it can drive the D1 projection without owning Autumn reads or
// D1 writes — keeping all of that at the edge, exactly as the Svix path does.
export async function autumnProjectInternal(req: Request, env: AutumnEnv): Promise<Response> {
  const rawBody = await req.text();
  const ts = req.headers.get("X-Timestamp") ?? "";
  const sig = req.headers.get("X-Signature") ?? "";
  if (!ts || !sig) return json({ error: "missing signature headers" }, 400);
  const tsNum = parseInt(ts, 10);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > SVIX_TOLERANCE_SEC) {
    return json({ error: "timestamp out of window" }, 401);
  }
  // POST signs {ts}.{path}{query}.{body} — matches edgeclient.sign.
  const url = new URL(req.url);
  const expected = await hmacHex(env.EVENT_SECRET, `${ts}.${url.pathname}${url.search}.${rawBody}`);
  if (!timingSafeEqual(expected, sig)) return json({ error: "signature mismatch" }, 401);

  let payload: { org_id?: string };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: "bad json" }, 400);
  }
  if (!payload.org_id) return json({ error: "org_id required" }, 400);

  try {
    await projectOrg(env, payload.org_id);
  } catch (err) {
    console.error(`autumn-webhook: internal project ${payload.org_id} failed`, err);
    return json({ error: "projection failed" }, 502);
  }
  return json({ ok: true, org_id: payload.org_id });
}


// Managed-agent runtime usage arrives only after the session Durable Object
// has finalized a bounded lease segment. The segment ID is the financial
// idempotency key; authenticated organization and session attribution travel
// with it, but only the fixed resource tier controls the Autumn feature.
const WORK_MINUTE_PLANS = new Set(["trial", "pro", "max"]);

// The funnel's billing.work_minutes_recorded, and billing.first_work_minute
// the first time an org's minutes are tracked. A retried segment emits again
// (Autumn drops the track, not the event); the first-minute stamp is set once.
async function recordWorkMinutes(
  env: AutumnEnv,
  orgID: string,
  customer: AutumnCustomer | null,
  w: { minutes: number; surface: "computer" | "automation" },
): Promise<void> {
  const plan =
    customer?.subscriptions?.find(
      (s) => (!s.status || s.status === "active") && WORK_MINUTE_PLANS.has(s.plan_id),
    )?.plan_id ?? null;
  await emitBillingEvent(env, "billing.work_minutes_recorded", {
    orgId: orgID,
    data: { minutes: Math.round(w.minutes * 100) / 100, surface: w.surface, plan },
  });
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const first = await env.OPENCOMPUTER_DB.prepare(
      `UPDATE orgs SET first_work_minute_at = ?1
       WHERE id = ?2 AND first_work_minute_at IS NULL
       RETURNING trial_started_at, created_at`,
    )
      .bind(nowSec, orgID)
      .first<{ trial_started_at: number | null; created_at: number }>();
    if (!first) return;
    const since = first.trial_started_at ?? first.created_at;
    await emitBillingEvent(env, "billing.first_work_minute", {
      orgId: orgID,
      data: { surface: w.surface, minutes_since_signup: Math.max(0, Math.round((nowSec - since) / 60)) },
    });
  } catch (err) {
    console.error(`agent runtime usage: first work minute for ${orgID}:`, (err as Error).message);
  }
}

export async function agentRuntimeUsageInternal(
  req: Request,
  env: AutumnEnv,
): Promise<Response> {
  const rawBody = await req.text();
  const ts = req.headers.get("X-Timestamp") ?? "";
  const sig = req.headers.get("X-Signature") ?? "";
  if (!ts || !sig) return json({ error: "missing signature headers" }, 400);
  const tsNum = parseInt(ts, 10);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > SVIX_TOLERANCE_SEC) {
    return json({ error: "timestamp out of window" }, 401);
  }
  const secret = env.AGENT_RUNTIME_USAGE_HMAC_SECRET;
  if (!secret) return json({ error: "agent runtime usage billing is not configured" }, 503);
  const url = new URL(req.url);
  const expected = await hmacHex(secret, `${ts}.${url.pathname}.${rawBody}`);
  if (!timingSafeEqual(expected, sig)) return json({ error: "signature mismatch" }, 401);

  let p: {
    org_id?: string;
    project_id?: string;
    environment?: string;
    deployment_id?: string;
    agent_id?: string;
    session_id?: string;
    microvm_id?: string;
    resource_tier?: string;
    quantity_seconds?: number;
    segment_started_at?: string;
    segment_ended_at?: string;
    close_reason?: string;
    idempotency_key?: string;
  };
  try {
    p = JSON.parse(rawBody);
  } catch {
    return json({ error: "bad json" }, 400);
  }
  if (!p.org_id || !p.session_id || !p.deployment_id || !p.agent_id || !p.idempotency_key) {
    return json(
      { error: "org_id, session_id, deployment_id, agent_id, and idempotency_key required" },
      400,
    );
  }
  if (p.resource_tier !== "2gb_1vcpu") {
    return json({ error: "unsupported resource_tier" }, 400);
  }
  if (!Number.isInteger(p.quantity_seconds) || Number(p.quantity_seconds) <= 0) {
    return json({ error: "quantity_seconds must be a positive integer" }, 400);
  }

  try {
    const customer = await getAutumnCustomer(env, p.org_id);
    if (!customer) {
      // No customer in Autumn, so tracking can never succeed. When D1 also
      // says the org is not billed through Autumn, the segment is accepted
      // unbilled and this line is the only record of it: it carries the whole
      // segment, so the time can be totalled or billed from logs. Delivery is
      // at least once, so a total counts each idempotency_key once. Otherwise
      // (an Autumn org without its customer, an org D1 does not know) it is a
      // fault and the sender retries. An org that has a customer is always
      // tracked, whatever D1 says.
      const org = await env.OPENCOMPUTER_DB.prepare("SELECT billing_provider FROM orgs WHERE id = ?1")
        .bind(p.org_id)
        .first<{ billing_provider: string }>();
      if (org?.billing_provider !== "legacy") {
        throw new Error(`no Autumn customer, billing_provider=${org?.billing_provider ?? "unknown org"}`);
      }
      console.log(
        JSON.stringify({
          event: "agent_runtime_usage_unbilled",
          account_id: p.org_id,
          billing_provider: org.billing_provider,
          session_id: p.session_id,
          deployment_id: p.deployment_id,
          agent_id: p.agent_id,
          microvm_id: p.microvm_id,
          resource_tier: p.resource_tier,
          quantity_seconds: p.quantity_seconds,
          segment_started_at: p.segment_started_at,
          segment_ended_at: p.segment_ended_at,
          close_reason: p.close_reason,
          idempotency_key: p.idempotency_key,
        }),
      );
      return json({ ok: true, billed: false, org_id: p.org_id, session_id: p.session_id });
    }

    // An org on a work-minute plan pays for this time in work minutes, and
    // past its pool $0.01 a minute from credits; anyone else keeps paying
    // agent runtime in credits. Either way one segment is one track under its
    // own key, so a retry that lands after a plan change is still dropped.
    const workMinutes = customer.balances?.[WORK_MINUTES_FEATURE_ID] !== undefined;
    const skip = workMinutes
      ? LEASE_CLOSE_REASONS.has(p.close_reason ?? "")
      : p.close_reason === TURN_CLOSE_REASON;
    if (skip) {
      return json({ ok: true, billed: false, org_id: p.org_id, session_id: p.session_id });
    }
    const featureID = workMinutes ? WORK_MINUTES_FEATURE_ID : AGENT_RUNTIME_FEATURE_ID;
    const remaining = await trackAutumnUsage(env, {
      customerID: p.org_id,
      featureID,
      value: workMinutes ? Number(p.quantity_seconds) / 60 : Number(p.quantity_seconds),
      idempotencyKey: p.idempotency_key,
    });
    if (remaining !== null && remaining <= 0) await projectOrg(env, p.org_id);
    else if (workMinutes && remaining !== null && minutesInWarningBand(customer, remaining)) {
      const minutes = { ...customer.balances?.[WORK_MINUTES_FEATURE_ID], remaining };
      const after = { ...customer, balances: { ...customer.balances, [WORK_MINUTES_FEATURE_ID]: minutes } };
      await refreshWarning(env, p.org_id, after as AutumnCustomer);
    }
    if (workMinutes) {
      await recordWorkMinutes(env, p.org_id, customer, {
        minutes: Number(p.quantity_seconds) / 60,
        surface: p.deployment_id === "computer" ? "computer" : "automation",
      });
    }
    return json({
      ok: true,
      billed: true,
      org_id: p.org_id,
      session_id: p.session_id,
      feature_id: featureID,
      remaining,
    });
  } catch (err) {
    console.error(
      `agent-runtime-usage: track failed org=${p.org_id} session=${p.session_id}`,
      err,
    );
    return json({ error: "agent runtime usage billing failed" }, 502);
  }
}

// ── self-healing gate ──────────────────────────────────────────────────────

// Negative cache so a broke org retrying in a loop can't hammer Autumn: at most
// one re-check per org per cooldown. Per-isolate + ephemeral, which is exactly
// the best-effort rate-limit we want (Workers recycle isolates frequently).
const lastHealCheck = new Map<string, number>();
const HEAL_COOLDOWN_MS = 10_000;
const HEAL_CACHE_CAP = 10_000;

// selfHealHalt is the 4th resume trigger: when a halted org actually hits a
// create/wake gate, re-check Autumn's authoritative balance (cooldown-gated)
// and re-project D1, so a user who just topped up isn't stuck behind a lagging
// webhook/reconciler. Returns whether the org is STILL halted afterward — the
// caller 402s on true, proceeds on false.
/**
 * The internal usage routes' signature: `X-Signature` = HMAC-SHA256(secret,
 * `${X-Timestamp}.${path}.${body}`), within SVIX_TOLERANCE_SEC. Null when it
 * holds; otherwise the response to send.
 */
export async function verifyInternalUsageSignature(
  req: Request,
  rawBody: string,
  secret: string | undefined,
): Promise<Response | null> {
  const ts = req.headers.get("X-Timestamp") ?? "";
  const sig = req.headers.get("X-Signature") ?? "";
  if (!ts || !sig) return json({ error: "missing signature headers" }, 400);
  const tsNum = parseInt(ts, 10);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > SVIX_TOLERANCE_SEC) {
    return json({ error: "timestamp out of window" }, 401);
  }
  if (!secret) return json({ error: "usage billing is not configured" }, 503);
  const expected = await hmacHex(secret, `${ts}.${new URL(req.url).pathname}.${rawBody}`);
  if (!timingSafeEqual(expected, sig)) return json({ error: "signature mismatch" }, 401);
  return null;
}

export async function selfHealHalt(env: AutumnEnv, orgID: string): Promise<boolean> {
  const now = Date.now();
  const last = lastHealCheck.get(orgID) ?? 0;
  if (now - last >= HEAL_COOLDOWN_MS) {
    if (lastHealCheck.size > HEAL_CACHE_CAP) lastHealCheck.clear();
    lastHealCheck.set(orgID, now);
    try {
      await projectOrg(env, orgID);
    } catch (err) {
      // Re-check failed — fall through and trust whatever D1 already holds
      // (fail closed: a still-halted projection keeps the org gated).
      console.error(`autumn: self-heal project ${orgID} failed`, err);
    }
  }
  const row = await env.OPENCOMPUTER_DB.prepare("SELECT is_halted FROM orgs WHERE id = ?1")
    .bind(orgID)
    .first<{ is_halted: number }>();
  return row?.is_halted === 1;
}

// ── halt rules (serverless-agents-ws 086, step 4) ───────────────────────────

export const TRIAL_DAYS = 3;
// A paid org whose payment is failing keeps working this long before it halts.
export const PAYMENT_GRACE_DAYS = 3;
const DAY_SEC = 86_400;

export type HaltReason =
  | "trial_minutes"
  | "trial_days"
  | "trial_tokens"
  | "credits_empty"
  | "payment"
  // No paid plan and no trial (169): a signup that hasn't subscribed, or a plan
  // that ended. Replaces "lapsed", which haltReason no longer returns; rows
  // projected before 169 may still hold it until their next projection.
  | "no_plan"
  | "lapsed"
  | "credits_exhausted";

// Credit-only halts keep a paid org's managed agents on the open-weight
// fallback model; every work-minute halt stops the org. NULL: halted before
// halt_reason existed, read as the old rule until the next projection.
export function haltKeepsFallback(reason: string | null | undefined): boolean {
  return reason == null || reason === "credits_exhausted";
}

function hasActiveSubscription(customer: AutumnCustomer, planID: string): boolean {
  return (customer.subscriptions ?? []).some((s) => s.plan_id === planID && (!s.status || s.status === "active"));
}

// The plans that put an org on a footing of its own: the credit rule's base,
// the trial, and the paid plans. An Autumn customer with none of them has no
// plan at all (169: the trial no longer auto-enables, and nothing replaces a
// paid plan when it ends).
const FOOTING_PLANS = ["base", "trial", "pro", "max"];

// haltReason decides whether an org is halted, and why. An org with no plan
// at all is halted as no_plan. Otherwise an org is on work minutes once
// Autumn shows a work_minutes balance; every other org keeps the credit rule
// until it is migrated (step 8). trial_started_at alone is not enough: signup
// stamped it even when the Autumn catalog had no trial plan yet.
export function haltReason(
  customer: AutumnCustomer,
  org: { trialStartedAt: number | null; paymentPastDueAt: number | null },
  nowSec: number,
): HaltReason | null {
  // Checked before the credit rule: a customer with no plan has no balances
  // either, which the credit rule would read as credits_exhausted, a halt that
  // keeps a paid org's fallback model.
  if (!FOOTING_PLANS.some((plan) => hasActiveSubscription(customer, plan))) return "no_plan";
  const credits = customer.balances?.[CREDITS_FEATURE_ID]?.remaining ?? 0;
  const minutesBalance = customer.balances?.[WORK_MINUTES_FEATURE_ID];
  if (minutesBalance === undefined) {
    return credits <= 0 ? "credits_exhausted" : null;
  }
  const minutes = minutesBalance?.remaining ?? 0;

  if (activeUsagePlan(customer) !== "base") {
    if (org.paymentPastDueAt != null && nowSec - org.paymentPastDueAt >= PAYMENT_GRACE_DAYS * DAY_SEC) {
      return "payment";
    }
    return minutes <= 0 && credits <= 0 ? "credits_empty" : null;
  }
  if (hasActiveSubscription(customer, "trial")) {
    // Until 169 Autumn re-enabled the trial when a paid plan ended; the
    // original start still counts, so such an org gets no second trial.
    if (org.trialStartedAt != null && nowSec - org.trialStartedAt >= TRIAL_DAYS * DAY_SEC) return "trial_days";
    if (minutes <= 0) return "trial_minutes";
    if (credits <= 0) return "trial_tokens";
    return null;
  }
  // Work minutes on base with no trial: a plan that ended, or the credit
  // rule's base beside a stale minutes balance. Either way, no plan to run on.
  return "no_plan";
}

// ── warnings before the stop (serverless-agents-ws 086, step 4) ─────────────

export type BillingWarning =
  | "trial_minutes"
  | "trial_days"
  | "trial_tokens"
  | "allowance_80"
  | "credits_low"
  | "payment_failed";

const TRIAL_MINUTES = 600;
const TRIAL_CREDITS = 10;
// Trial: warn at 480 of 600 minutes, 1 day left, or $8 of the $10 spent.
const TRIAL_WARN_MINUTES_LEFT = 120;
const TRIAL_WARN_DAYS_LEFT = 1;
const TRIAL_WARN_CREDITS_LEFT = 2;
// Paid: warn at 80% of the month's minutes, and when the credits that pay past
// them run under $5 with no auto top-up to refill them.
const PLAN_WORK_MINUTES: Record<string, number> = { pro: 2_000, max: 25_000 };
const ALLOWANCE_WARN_FRACTION = 0.2;
const CREDITS_LOW = 5;

function hasAutoTopup(customer: AutumnCustomer): boolean {
  return (customer.billing_controls?.auto_topups ?? []).some((a) => a.feature_id === CREDITS_FEATURE_ID && a.enabled);
}

// billingWarning says which limit an org is about to hit, or null when none is
// near or it is already halted. A failing payment comes first, since it stops
// the org whatever its usage; otherwise the trial warns about the limit with
// the smallest share left, and a paid org about low credits before 80% of its
// minutes, since credits are the last thing between it and the stop.
export function billingWarning(
  customer: AutumnCustomer,
  org: { trialStartedAt: number | null; paymentPastDueAt: number | null },
  nowSec: number,
): BillingWarning | null {
  if (haltReason(customer, org, nowSec) !== null) return null;
  const plan = activeUsagePlan(customer);
  // Any paid org, credit plans included, is told its payment failed.
  if (plan !== "base" && org.paymentPastDueAt != null) return "payment_failed";
  const credits = customer.balances?.[CREDITS_FEATURE_ID]?.remaining ?? 0;
  const minutesBalance = customer.balances?.[WORK_MINUTES_FEATURE_ID];
  // No minutes balance means Autumn has no trial plan for the org yet, so it is
  // on the credit rule like haltReason says, whatever trial_started_at holds.
  if (minutesBalance === undefined) return null;
  const minutes = minutesBalance.remaining ?? 0;

  if (plan !== "base") {
    const allowance = PLAN_WORK_MINUTES[plan];
    if (minutesBalance === undefined || allowance === undefined) return null;
    const allowanceNear = minutes <= allowance * ALLOWANCE_WARN_FRACTION;
    if (allowanceNear && credits < CREDITS_LOW && !hasAutoTopup(customer)) return "credits_low";
    return allowanceNear ? "allowance_80" : null;
  }

  // haltReason returned null, so this is a running trial.
  const near: Array<[BillingWarning, number]> = [];
  if (minutes <= TRIAL_WARN_MINUTES_LEFT) near.push(["trial_minutes", minutes / TRIAL_MINUTES]);
  if (org.trialStartedAt != null) {
    const daysLeft = TRIAL_DAYS - (nowSec - org.trialStartedAt) / DAY_SEC;
    if (daysLeft <= TRIAL_WARN_DAYS_LEFT) near.push(["trial_days", daysLeft / TRIAL_DAYS]);
  }
  if (credits <= TRIAL_WARN_CREDITS_LEFT) near.push(["trial_tokens", credits / TRIAL_CREDITS]);
  near.sort((a, b) => a[1] - b[1]);
  return near[0]?.[0] ?? null;
}

// Usage only moves a warning once the balance it spends is inside a warning
// line: the trial's last 120 minutes or the last 20% of the month's, and
// credits under $5 (the trial's $2 line is inside it). Above the lines the
// usage paths skip the check, so a usage event costs no extra reads.
function minutesInWarningBand(customer: AutumnCustomer, minutesRemaining: number): boolean {
  const plan = activeUsagePlan(customer);
  const line = plan === "base" ? TRIAL_WARN_MINUTES_LEFT : (PLAN_WORK_MINUTES[plan] ?? 0) * ALLOWANCE_WARN_FRACTION;
  return minutesRemaining <= line;
}

export function creditsInWarningBand(creditsRemaining: number): boolean {
  return creditsRemaining > 0 && creditsRemaining <= CREDITS_LOW;
}

// refreshWarning re-projects an org whose stored warning is no longer the one
// its balances and clock give, for the usage paths that otherwise project only
// at exhaustion. It compares against the stored warning with the real clock, so
// a trial_days warning that minutes or credits now outrank is replaced too.
export async function refreshWarning(env: AutumnEnv, orgID: string, customer?: AutumnCustomer | null): Promise<void> {
  const row = await env.OPENCOMPUTER_DB.prepare(
    "SELECT trial_started_at, payment_past_due_at, billing_warning FROM orgs WHERE id = ?1",
  )
    .bind(orgID)
    .first<{ trial_started_at: number | null; payment_past_due_at: number | null; billing_warning: string | null }>();
  if (!row) return;
  const cust = customer ?? (await getAutumnCustomer(env, orgID));
  if (!cust) return;
  const clock = { trialStartedAt: row.trial_started_at ?? null, paymentPastDueAt: row.payment_past_due_at ?? null };
  if (billingWarning(cust, clock, Math.floor(Date.now() / 1000)) !== (row.billing_warning ?? null)) {
    await projectOrg(env, orgID);
  }
}

// The trial age at which trial_days starts, for the billing clock.
export const TRIAL_WARN_AFTER_SEC = (TRIAL_DAYS - TRIAL_WARN_DAYS_LEFT) * DAY_SEC;

// syncAutumnToD1 reads Autumn's authoritative balance/plans and writes the D1
// projection (is_halted / halt_reason / usage_plan / billing_warning). Returns
// the halt transition. Reusable by the dashboard (checkout-return) since it
// needs no secrets beyond the Autumn key.
export interface AutumnSyncResult {
  customer: AutumnCustomer;
  creditsRemaining: number; // dollars
  halted: boolean;
  haltReason: HaltReason | null;
  warning: BillingWarning | null;
  wasHalted: boolean;
  usagePlan: UsagePlan;
}

export async function syncAutumnToD1(env: AutumnSyncEnv, orgID: string): Promise<AutumnSyncResult | null> {
  const cust = await getAutumnCustomer(env, orgID);
  if (!cust) {
    console.error(`autumn: customer ${orgID} not found in Autumn`);
    return null;
  }

  const creditsRemaining = cust.balances?.[CREDITS_FEATURE_ID]?.remaining ?? 0;
  const usagePlan = activeUsagePlan(cust);
  const nowSec = Math.floor(Date.now() / 1000);

  const prevRow = await env.OPENCOMPUTER_DB.prepare(
    "SELECT is_halted, halted_at, usage_plan, payment_past_due_at, trial_started_at, billing_warning FROM orgs WHERE id = ?1",
  )
    .bind(orgID)
    .first<{
      is_halted: number;
      halted_at: number | null;
      usage_plan: UsagePlan;
      payment_past_due_at: number | null;
      trial_started_at: number | null;
      billing_warning?: string | null;
    }>();
  const wasHalted = prevRow?.is_halted === 1;
  const clock = { trialStartedAt: prevRow?.trial_started_at ?? null, paymentPastDueAt: prevRow?.payment_past_due_at ?? null };
  const reason = haltReason(cust, clock, nowSec);
  const halted = reason !== null;
  const warning = billingWarning(cust, clock, nowSec);
  // Since when the org has been halted, for any reason: kept across projections
  // while it stays halted (blue parks an unpaid computer 7 days in, 086).
  const haltedAt = halted ? (wasHalted && prevRow?.halted_at ? prevRow.halted_at : nowSec) : null;

  // Compare-and-set the plan first: the webhook, checkout-return and the cron can
  // project the same change concurrently, and only the writer that moves it emits.
  // Dropping to no paid plan clears the past-due mark once it has been read.
  const fromPlan = prevRow?.usage_plan;
  let planChange: Record<string, string> | null = null;
  if (fromPlan && fromPlan !== usagePlan) {
    const moved = await env.OPENCOMPUTER_DB.prepare(
      `UPDATE orgs SET usage_plan = ?1, payment_past_due_at = CASE WHEN ?1 = 'base' THEN NULL ELSE payment_past_due_at END
       WHERE id = ?2 AND usage_plan = ?3`,
    )
      .bind(usagePlan, orgID, fromPlan)
      .run();
    if (moved.meta?.changes === 1) {
      const lapsed = prevRow?.payment_past_due_at != null;
      planChange = { from: fromPlan, to: usagePlan, kind: planChangeKind(fromPlan, usagePlan, lapsed) };
    }
  }

  // billing_warning_at marks when the org started being warned and holds while
  // any warning stands, so a surface can tell each reason once per episode.
  await env.OPENCOMPUTER_DB.prepare(
    `UPDATE orgs SET is_halted = ?1, halted_at = ?2, usage_plan = ?3, updated_at = ?4,
       halt_reason = ?6, billing_warning = ?7,
       billing_warning_at = CASE WHEN ?7 IS NULL THEN NULL ELSE COALESCE(billing_warning_at, ?4) END
     WHERE id = ?5`,
  )
    .bind(halted ? 1 : 0, haltedAt, usagePlan, nowSec, orgID, reason, warning)
    .run();

  // After the writes, so the event's send time never widens the window in which
  // a concurrent projection can interleave.
  if (planChange) {
    const [campaign, promo] = await Promise.all([orgCampaign(env.OPENCOMPUTER_DB, orgID), orgPromo(env.OPENCOMPUTER_DB, orgID)]);
    await emitBillingEvent(env, "billing.plan_changed", {
      orgId: orgID,
      data: { ...planChange, ...(campaign ? { campaign } : {}), ...(promo && planChange.to !== "base" ? { promo } : {}) },
    });
  }

  // Lifecycle email (088), on the transition only: the first trial warning and
  // a fresh halt on a trial limit. notifyTrialEvent also claims each event once
  // per org, against concurrent projections that both see the transition.
  const lowReason = trialReason(warning);
  if (lowReason && !trialReason(prevRow?.billing_warning)) await notifyTrialEvent(env, orgID, "trial_low", lowReason);
  // A trial that ran out of days long ago (an org idle since before the clock
  // shipped, or a cancelled paid org back on the trial plan) halts silently:
  // only a trial that just ended is news to the owner or to us.
  const endReason = trialReason(reason);
  const staleEnd =
    endReason === "days" && (clock.trialStartedAt == null || nowSec - clock.trialStartedAt >= (TRIAL_DAYS + 1) * DAY_SEC);
  if (endReason && !wasHalted && !staleEnd) {
    await notifyTrialEvent(env, orgID, "trial_ended", endReason);
    await sendSlackAlert(env, trialEndedAlert(orgID, endReason));
  }
  if (planChange) await syncLoopsPlan(env, orgID, usagePlan);

  // A promo checkout that has now been paid takes its claim (and early slot).
  // Every projection runs this, so the webhook, the checkout return and the
  // billing page all get there; it is a no-op without a pending claim.
  if (isPaidUsagePlan(usagePlan)) {
    // Remember that the org has paid (orgs.paid_plan_at, migration 0028): the
    // Max first-month offer is for orgs that never did. Best-effort; a database
    // without the column yet just skips it.
    try {
      await env.OPENCOMPUTER_DB.prepare("UPDATE orgs SET paid_plan_at = ?1 WHERE id = ?2 AND paid_plan_at IS NULL")
        .bind(nowSec, orgID)
        .run();
    } catch (err) {
      console.error(`billing: stamp paid_plan_at org=${orgID}`, err);
    }
    await activatePromoClaim(env.OPENCOMPUTER_DB, orgID, usagePlan, nowSec * 1_000).catch((err) =>
      console.error(`promo: activate claim org=${orgID}`, err),
    );
  }

  return { customer: cust, creditsRemaining, halted, haltReason: reason, warning, wasHalted, usagePlan };
}

// autumnSetProviderInternal flips D1 orgs.billing_provider for one org (the
// migrate tool's D1 half; cell-PG is flipped by the Go cmd). EVENT_SECRET HMAC.
// On →autumn it also projects (is_halted etc. from Autumn) so the
// edge gates are correct the instant the flag flips. Body: {org_id, provider}.
export async function autumnSetProviderInternal(req: Request, env: AutumnEnv): Promise<Response> {
  const rawBody = await req.text();
  const ts = req.headers.get("X-Timestamp") ?? "";
  const sig = req.headers.get("X-Signature") ?? "";
  if (!ts || !sig) return json({ error: "missing signature headers" }, 400);
  const tsNum = parseInt(ts, 10);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > SVIX_TOLERANCE_SEC) {
    return json({ error: "timestamp out of window" }, 401);
  }
  const url = new URL(req.url);
  const expected = await hmacHex(env.EVENT_SECRET, `${ts}.${url.pathname}${url.search}.${rawBody}`);
  if (!timingSafeEqual(expected, sig)) return json({ error: "signature mismatch" }, 401);

  let p: { org_id?: string; provider?: string };
  try {
    p = JSON.parse(rawBody);
  } catch {
    return json({ error: "bad json" }, 400);
  }
  if (!p.org_id || (p.provider !== "autumn" && p.provider !== "legacy")) {
    return json({ error: "org_id + provider ('autumn'|'legacy') required" }, 400);
  }
  try {
    await env.OPENCOMPUTER_DB.prepare("UPDATE orgs SET billing_provider = ?1, updated_at = ?2 WHERE id = ?3")
      .bind(p.provider, Math.floor(Date.now() / 1000), p.org_id)
      .run();
    if (p.provider === "autumn") await projectOrg(env, p.org_id);
  } catch (err) {
    console.error(`autumn-set-provider ${p.org_id} → ${p.provider} failed`, err);
    return json({ error: "set provider failed" }, 502);
  }
  return json({ ok: true, org_id: p.org_id, provider: p.provider });
}

// projectOrg re-checks Autumn and writes the D1 projection. It used to also
// dispatch /admin/halt-org to the sandbox cells on a fresh halt; the cells are
// retired (097 step 7.2), so the projection is the whole job. The edge gates,
// the managed-agents credit gate among them, read is_halted from D1, so a halt
// still takes effect the moment it is projected, and a top-up clears it.
export async function projectOrg(env: AutumnEnv, orgID: string): Promise<void> {
  await syncAutumnToD1(env, orgID);
}

// createAutumnCustomer provisions an Autumn customer (id = our org UUID) →
// Autumn auto-attaches the `trial` plan (600 work minutes, $10). POSTing an
// existing id returns the existing customer, so it's idempotent/retry-safe.
export async function createAutumnCustomer(
  env: AutumnApiEnv,
  p: { id: string; name: string; email: string },
): Promise<void> {
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const resp = await fetch(`${base}/customers`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ id: p.id, name: p.name, email: p.email }),
  });
  if (!resp.ok) throw new Error(`autumn create customer ${resp.status}: ${await resp.text()}`);
}

export async function getAutumnCustomer(env: AutumnApiEnv, customerID: string): Promise<AutumnCustomer | null> {
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const resp = await fetch(`${base}/customers/${encodeURIComponent(customerID)}`, {
    headers: { Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}` },
  });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`autumn GET customer ${resp.status}: ${await resp.text()}`);
  return (await resp.json()) as AutumnCustomer;
}

// trackAutumnUsage records metered usage against a feature. Autumn dedupes on
// idempotency_key across ALL customers, so the key must be globally unique and
// stable across retries (see usageIdempotencyKey). Returns the post-track
// `credits` balance so the caller can halt on exhaustion.
//
// A 409 duplicate_idempotency_key means this bucket already landed on an earlier
// run (the watermark write failed after the track) — not an error. We re-read
// the balance so the halt check still fires if this was the exhausting bucket.
export async function trackAutumnUsage(
  env: AutumnApiEnv,
  p: { customerID: string; featureID: string; value: number; idempotencyKey: string },
): Promise<number | null> {
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const resp = await fetch(`${base}/track`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`,
      "content-type": "application/json",
      "Idempotency-Key": p.idempotencyKey,
    },
    body: JSON.stringify({
      customer_id: p.customerID,
      feature_id: p.featureID,
      value: p.value,
      idempotency_key: p.idempotencyKey,
    }),
  });
  if (resp.ok) {
    const body = (await resp.json()) as { balance?: { remaining?: number } };
    return body.balance?.remaining ?? null;
  }
  if (resp.status === 409) {
    const text = await resp.text();
    if (text.includes("duplicate_idempotency_key")) {
      const cust = await getAutumnCustomer(env, p.customerID);
      return cust?.balances?.[CREDITS_FEATURE_ID]?.remaining ?? null;
    }
    throw new Error(`autumn track 409: ${text}`);
  }
  throw new Error(`autumn track ${resp.status}: ${await resp.text()}`);
}

// CheckoutOption sets a quantity for a priced feature in the product (e.g. the
// number of $1 credits in a top-up).
export interface AutumnCheckoutOption {
  feature_id: string;
  quantity: number;
}

export interface AutumnCheckoutResult {
  // null when the customer already has a payment method on file — Autumn expects
  // a direct /attach instead of a hosted checkout redirect (see autumnPurchase).
  url: string | null;
  total?: number;
  currency?: string;
}

// autumnCheckout creates an Autumn (Stripe-backed) checkout — a one-off credit
// top-up (product_id="top_up", options=[{feature_id:"credits", quantity:N}]) or
// a concurrency plan subscription (product_id="concurrency_pro" etc.). Shape
// confirmed live against the Autumn sandbox.
export async function autumnCheckout(
  env: AutumnApiEnv,
  params: { customerId: string; productId: string; options?: AutumnCheckoutOption[]; successUrl: string },
): Promise<AutumnCheckoutResult> {
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const body: Record<string, unknown> = {
    customer_id: params.customerId,
    product_id: params.productId,
    success_url: params.successUrl,
  };
  if (params.options && params.options.length > 0) body.options = params.options;
  const resp = await fetch(`${base}/checkout`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`autumn checkout ${resp.status}: ${await resp.text()}`);
  return (await resp.json()) as AutumnCheckoutResult;
}

// autumnAttach completes a purchase using the customer's existing payment method
// — no hosted checkout. Used when /checkout returns url=null (a card is on file).
export async function autumnAttach(
  env: AutumnApiEnv,
  params: { customerId: string; productId: string; options?: AutumnCheckoutOption[] },
): Promise<void> {
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const body: Record<string, unknown> = { customer_id: params.customerId, product_id: params.productId };
  if (params.options && params.options.length > 0) body.options = params.options;
  const resp = await fetch(`${base}/attach`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`autumn attach ${resp.status}: ${await resp.text()}`);
  // code=checkout_created means there was no chargeable card so Autumn made a
  // hosted checkout instead of charging — for our "charge the card on file" path
  // that's a failure, not success. Surface it rather than silently no-op'ing.
  const d = (await resp.json()) as { code?: string };
  if (d.code === "checkout_created") {
    throw new Error("autumn attach: no payment method on file (got checkout_created)");
  }
}

// autumnPurchase buys a recurring plan or concurrency add-on, handling both
// Autumn flows. It gates direct /attach on a prior top-up or paid subscription —
// either is reliable evidence that a card is on file. We deliberately do NOT
// use the /checkout `url` probe to
// detect a card: it can spuriously return null for a CARDLESS org, which then
// takes the attach path → Autumn returns checkout_created → autumnAttach throws
// → 502 (the same failure we fixed for top-up via autumnTopUpCharge). So:
//   card on file (hasToppedUp) → /attach, immediate charge, return url=null
//   no card                    → hosted checkout to collect a card + purchase
// Returns the url to redirect to, or null when the charge already completed
// (caller should just refresh the balance — no redirect).
export async function autumnPurchase(
  env: AutumnApiEnv,
  params: { customerId: string; productId: string; options?: AutumnCheckoutOption[]; successUrl: string },
): Promise<{ url: string | null }> {
  const customer = await getAutumnCustomer(env, params.customerId);
  const hasPaidSubscription = (customer?.subscriptions ?? []).some(
    (subscription) =>
      (subscription.plan_id === "pro" || subscription.plan_id === "max") &&
      (!subscription.status || subscription.status === "active"),
  );
  const hasToppedUp = (customer?.purchases ?? []).some(
    (purchase) => purchase.plan_id === "top_up",
  );
  if (hasToppedUp || hasPaidSubscription) {
    await autumnAttach(env, { customerId: params.customerId, productId: params.productId, options: params.options });
    return { url: null };
  }
  const co = await autumnCheckout(env, params);
  return { url: co.url };
}

// autumnUsagePlanPurchase uses Autumn's current billing.attach API for the
// mutually-exclusive Usage / Pro / Max plan group. When a customer leaves the
// free Usage plan, preserve only the remaining shared-credit balance from that
// plan. Purchased top-ups are already independent balances and continue to
// stack; paid-plan switches keep Autumn's normal replacement/proration rules.
export async function autumnUsagePlanPurchase(
  env: AutumnApiEnv,
  params: {
    customerId: string;
    planId: "pro" | "max";
    successUrl: string;
    // A downgrade waits for the period end (086 "Plan changes").
    planSchedule?: "immediate" | "end_of_cycle";
    // A promotion's terms for this customer only (promo_claims.ts): Autumn's
    // attach `customize` replaces the plan's base price and its items.
    customize?: { price: number; workMinutes: number };
    // An Autumn reward (coupon) on the checkout, e.g. `max_first_month`: the
    // catalog plan with the reward's discount on the first invoice.
    rewardId?: string;
    // The customer, when the caller has already loaded it.
    customer?: AutumnCustomer | null;
  },
): Promise<{ url: string | null }> {
  const customer = params.customer !== undefined ? params.customer : await getAutumnCustomer(env, params.customerId);
  // Only the pre-trial `base` grant carries. The 3-day trial's minutes and $10
  // token credit do not (serverless-agents-ws 086 "Plan changes": trial → paid
  // starts the paid allowance fresh).
  const upgradingFromUsage = (customer?.subscriptions ?? []).some(
    (subscription) =>
      subscription.plan_id === "base" &&
      (!subscription.status || subscription.status === "active"),
  );
  const body: Record<string, unknown> = {
    customer_id: params.customerId,
    plan_id: params.planId,
    success_url: params.successUrl,
    plan_schedule: params.planSchedule ?? "immediate",
  };
  if (upgradingFromUsage) {
    body.carry_over_balances = {
      enabled: true,
      feature_ids: [CREDITS_FEATURE_ID],
    };
  }
  if (params.customize) body.customize = usagePlanCustomize(params.customize);
  if (params.rewardId) body.discounts = [{ reward_id: params.rewardId }];

  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const resp = await fetch(`${base}/billing.attach`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`,
      "content-type": "application/json",
      "x-api-version": "2.3.0",
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`autumn billing.attach ${resp.status}: ${await resp.text()}`);
  const result = (await resp.json()) as { payment_url?: string | null };
  return { url: result.payment_url ?? null };
}

// usagePlanCustomize is a Pro/Max plan for one customer at another monthly
// price and minute pool. `items` replaces the plan's items wholesale, so it
// restates every catalog item of pro and max (scripts/autumn/autumn.config.ts):
// the monthly work-minute pool and the BYO model subscription entitlement.
export function usagePlanCustomize(terms: { price: number; workMinutes: number }): Record<string, unknown> {
  return {
    price: { amount: terms.price, interval: "month" },
    items: [
      { feature_id: WORK_MINUTES_FEATURE_ID, included: terms.workMinutes, reset: { interval: "month" } },
      { feature_id: BYO_MODEL_SUBSCRIPTIONS_FEATURE_ID },
    ],
  };
}

// The catalog Pro and Max: monthly price and work-minute pool, as
// scripts/autumn/autumn.config.ts defines them. A promo revert restates these
// with usagePlanCustomize; keep the two in step.
export const USAGE_PLAN_CATALOG: Record<"pro" | "max", { price: number; workMinutes: number }> = {
  pro: { price: 20, workMinutes: 2_000 },
  max: { price: 200, workMinutes: 25_000 },
};

// autumnRevertUsagePlan puts a promotional Pro/Max customer (a `customize`
// offer such as BFCM) back on the catalog price and minutes —
// POST /billing.update with `customize` at the catalog terms
// (USAGE_PLAN_CATALOG) and proration_behavior "none".
//
// Why not billing.attach of the catalog plan (the old revert, with
// plan_schedule end_of_cycle): Autumn refuses to attach a plan the customer is
// already on, customized version or not. Sandbox, 2026-12-12: 400
// plan_already_attached, "Cannot attach because the customer's current product
// 'Max' is the same as the product being attached" — so every revert failed.
// billing.update on the same plan is the call that changes a subscription's
// customization; in the sandbox its preview charged $0 now and $200 next
// cycle, and the real call returned { payment_url: null } with no invoice.
//
// It takes effect in Autumn at once, with nothing prorated: Stripe bills the
// catalog price from the next renewal. So the caller (runPromoRevertSweep)
// makes it only near the end of the claim's last billing period.
export async function autumnRevertUsagePlan(
  env: AutumnApiEnv,
  params: { customerId: string; planId: "pro" | "max" },
): Promise<void> {
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const resp = await fetch(`${base}/billing.update`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`,
      "content-type": "application/json",
      "x-api-version": "2.3.0",
    },
    body: JSON.stringify({
      customer_id: params.customerId,
      plan_id: params.planId,
      proration_behavior: "none",
      customize: usagePlanCustomize(USAGE_PLAN_CATALOG[params.planId]),
    }),
  });
  if (!resp.ok) throw new Error(`autumn billing.update (revert) ${resp.status}: ${await resp.text()}`);
}

// autumnSetupPayment creates a Stripe SETUP session that saves a card for future
// OFF-SESSION use — POST /v1/billing.setup_payment. It does NOT charge (setup
// mode), so arming auto-recharge takes a follow-up /attach once the card is on
// file (see autumnTopUpCharge + the ?charge_topup return handler). Returns the
// URL to redirect the customer to.
export async function autumnSetupPayment(
  env: AutumnApiEnv,
  params: { customerId: string; successUrl: string },
): Promise<{ url: string | null }> {
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const resp = await fetch(`${base}/billing.setup_payment`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ customer_id: params.customerId, success_url: params.successUrl }),
  });
  if (!resp.ok) throw new Error(`autumn setup_payment ${resp.status}: ${await resp.text()}`);
  const d = (await resp.json()) as { url?: string };
  return { url: d.url ?? null };
}

// autumnOpenCustomerPortal creates a Stripe billing-portal session (hosted by
// Stripe, brokered by Autumn) so the customer can view / update / remove their
// saved card and download invoices — POST /billing.open_customer_portal.
// Compliance: anyone with a card on file must be able to manage it. The card for
// an Autumn org lives under Autumn's Stripe account, so this — NOT the edge's
// direct /billing/portal — is the correct surface for prepaid orgs. Returns the
// hosted portal URL (null if the customer has no billing account yet).
export async function autumnOpenCustomerPortal(
  env: AutumnApiEnv,
  params: { customerId: string; returnUrl: string },
): Promise<{ url: string | null }> {
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const resp = await fetch(`${base}/billing.open_customer_portal`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`,
      "content-type": "application/json",
      "x-api-version": "2.3.0",
    },
    body: JSON.stringify({ customer_id: params.customerId, return_url: params.returnUrl }),
  });
  if (!resp.ok) throw new Error(`autumn open_customer_portal ${resp.status}: ${await resp.text()}`);
  const d = (await resp.json()) as { url?: string };
  return { url: d.url ?? null };
}

// autumnCancelPlan cancels a paid plan at the end of its period, or with
// `uncancel` keeps it (also dropping a scheduled downgrade) —
// POST /billing.update. Nothing replaces the plan when it ends (169: the trial
// no longer auto-enables), so the webhook's projection halts the org as
// no_plan; an org cancelled before 169 got the trial back, and its old start
// halts it as trial_days.
export async function autumnCancelPlan(
  env: AutumnApiEnv,
  params: { customerId: string; planId: "pro" | "max"; action: "cancel_end_of_cycle" | "uncancel" },
): Promise<void> {
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const resp = await fetch(`${base}/billing.update`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`,
      "content-type": "application/json",
      "x-api-version": "2.3.0",
    },
    body: JSON.stringify({ customer_id: params.customerId, plan_id: params.planId, cancel_action: params.action }),
  });
  if (!resp.ok) throw new Error(`autumn billing.update ${resp.status}: ${await resp.text()}`);
}

// autumnTopUpCharge buys `quantity` credits while ensuring the card ends up saved
// OFF-SESSION — so a top-up also ARMS auto-recharge. No single Autumn hosted flow
// does both (a /checkout top-up charges but leaves the card on-session-only;
// setup_payment saves off-session but doesn't charge), so:
//   - card already on file → /attach charges directly (no redirect), {url:null}.
//   - no card → setup_payment saves the card off-session and returns a redirect
//     URL; the CHARGE happens when the user returns — the caller's successUrl must
//     carry ?charge_topup=<quantity> so the UI fires the /attach on return.
export async function autumnTopUpCharge(
  env: AutumnApiEnv,
  params: { customerId: string; quantity: number; successUrl: string },
): Promise<{ url: string | null }> {
  // hasToppedUp = a top-up has been charged = a card is on file (reliable). We do
  // NOT probe /checkout — it spuriously returns url=null for cardless customers.
  if (await autumnHasToppedUp(env, params.customerId)) {
    const options = [{ feature_id: "credits", quantity: params.quantity }];
    await autumnAttach(env, { customerId: params.customerId, productId: "top_up", options });
    return { url: null };
  }
  return autumnSetupPayment(env, { customerId: params.customerId, successUrl: params.successUrl });
}

// autumnHasToppedUp reports whether the customer has ever charged a top-up. Since
// every top-up goes through autumnTopUpCharge (off-session), this doubles as the
// "auto-recharge is armed" signal: true means enabling auto-recharge needs no new
// charge; false means the first recharge must run to arm it.
export async function autumnHasToppedUp(env: AutumnApiEnv, customerId: string): Promise<boolean> {
  const cust = await getAutumnCustomer(env, customerId);
  return (cust?.purchases ?? []).some((p) => p.plan_id === "top_up");
}

// autumnSetAutoTopup configures (or disables) automatic credit top-up for the
// `credits` feature. POST /customers/{id} with billing_controls.auto_topups —
// confirmed live: after every track() Autumn checks the balance and, if below
// `threshold`, charges the saved card for `quantity` credits (30s cooldown).
// Requires a payment method on file to actually charge (config persists either way).
export async function autumnSetAutoTopup(
  env: AutumnApiEnv,
  customerID: string,
  cfg: { enabled: boolean; threshold: number; quantity: number; budget: number },
): Promise<void> {
  if (
    cfg.enabled &&
    (!Number.isInteger(cfg.threshold) ||
      cfg.threshold < 0 ||
      !Number.isInteger(cfg.quantity) ||
      cfg.quantity < 1 ||
      !Number.isInteger(cfg.budget) ||
      cfg.budget < cfg.quantity ||
      cfg.budget % cfg.quantity !== 0)
  ) {
    throw new Error("auto-topup requires integer threshold, quantity, and a monthly budget divisible by quantity");
  }
  const base = env.AUTUMN_BASE_URL || DEFAULT_BASE_URL;
  const autoTopup: Record<string, unknown> = {
    feature_id: CREDITS_FEATURE_ID,
    enabled: cfg.enabled,
    threshold: cfg.threshold,
    quantity: cfg.quantity,
  };
  if (cfg.enabled) {
    autoTopup.purchase_limit = {
      interval: "month",
      interval_count: 1,
      limit: cfg.budget / cfg.quantity,
    };
  }
  const resp = await fetch(`${base}/customers/${encodeURIComponent(customerID)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.AUTUMN_SECRET_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      billing_controls: {
        auto_topups: [autoTopup],
      },
    }),
  });
  if (!resp.ok) throw new Error(`autumn set auto-topup ${resp.status}: ${await resp.text()}`);
}

// ── crypto ─────────────────────────────────────────────────────────────────

// Svix signature: base64( HMAC_SHA256( "{id}.{ts}.{body}", base64decode(secret) ) ),
// matched against any "v1,<sig>" entry in the space-separated svix-signature header.
async function verifySvix(secret: string, headers: Headers, body: string): Promise<boolean> {
  const id = headers.get("svix-id");
  const ts = headers.get("svix-timestamp");
  const sigHeader = headers.get("svix-signature");
  if (!id || !ts || !sigHeader) return false;

  const tsNum = parseInt(ts, 10);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > SVIX_TOLERANCE_SEC) return false;

  const rawSecret = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const keyBytes = base64ToBytes(rawSecret);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`));
  const expected = bytesToBase64(new Uint8Array(mac));

  for (const part of sigHeader.split(" ")) {
    const comma = part.indexOf(",");
    const sig = comma >= 0 ? part.slice(comma + 1) : part;
    if (sig && timingSafeEqual(sig, expected)) return true;
  }
  return false;
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
