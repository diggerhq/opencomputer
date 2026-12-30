// The credit gate in front of the computer (work 052): before a turn wakes
// or is delivered to the computer, the organization passes the same admission
// bluecode runs for autonomous serverless agent sessions
// (src/edge/billing-admission.ts, the public edge's billing projection through
// the OPENCOMPUTER_BILLING binding). A computer session spends runtime and
// model credits exactly like one, so it is admitted exactly like one.
//
//   - denied (a halted free organization: insufficient credits) or allowed
//     with `modelAccess: "fallback"` (a halted paid organization): the
//     message is not delivered; its thread is owed the paywall (Slack's
//     billing-notices.ts). Serverless agents move a halted paid organization's model
//     calls to the open-weight fallback model; Claude Code on the computer
//     cannot, and its capped key would only fail the turn, so every
//     organization out of credits hits the same paywall
//     (2026-10-15: "when you run out it should make you hit a paywall in
//     slack"), unless it connected a healthy fallback of its own (work 164):
//     its turns run on that (durable-object.ts `onFallbackOnly`, 2026-12-24);
//   - no binding (development): allowed;
//   - billing unavailable: throws, and the owed drain retries the message.

import {
  AutonomousBillingAdmissionError,
  type AutonomousBillingEnv,
  autonomousBillingAdmission,
} from "../../edge/billing-admission.js";

/** The warning standing when billing last answered: its reason, and when the run of warnings it belongs to began. */
export type BillingWarning = { reason: string; since: number | null };

/** Refused: `onPro` when the organization is on the $200 plan ("max"); `haltReason` as billing says. Admitted: `warning` when a limit is near. */
export type DeliveryAdmission = { deliver: boolean; onPro?: boolean; haltReason?: string | null; warning?: BillingWarning };

export async function admitDelivery(env: AutonomousBillingEnv, organizationId: string): Promise<DeliveryAdmission> {
  try {
    const admission = await autonomousBillingAdmission(env, organizationId);
    if (admission?.modelAccess === "fallback") {
      console.log(JSON.stringify({ level: "warn", event: "computer.admission_denied_halted_paid", orgId: organizationId }));
      return { deliver: false, onPro: admission.usagePlan === "max", haltReason: admission.haltReason ?? null };
    }
    return admission?.warning ? { deliver: true, warning: { reason: admission.warning, since: admission.warningSince ?? null } } : { deliver: true };
  } catch (error) {
    if (error instanceof AutonomousBillingAdmissionError && error.code === "insufficient_credits") {
      return { deliver: false, haltReason: error.haltReason };
    }
    throw error;
  }
}

/**
 * A published bot's turn is refused for lack of a plan: what had nothing for it. `admission`: billing admits no turn;
 * `route`: no route was found; `provider`: the model's provider refused it for credits. Its owner's plan could not serve either.
 */
export function logBotTurnRefused(accountId: string, leg: "admission" | "route" | "provider"): void {
  console.log(JSON.stringify({ level: "info", event: "computer.bot_turn_refused", accountId, leg }));
}

/** On the $200 plan ("max"), for the notice. Billing refusing or unavailable reads as free. */
export async function onProPlan(env: AutonomousBillingEnv, organizationId: string): Promise<boolean> {
  return (await refusal(env, organizationId)).onPro === true;
}

/** What a turn refused mid-flight tells the thread: the plan and why billing halted it, when it says. */
export async function refusal(env: AutonomousBillingEnv, organizationId: string): Promise<{ onPro: boolean; haltReason: string | null }> {
  try {
    const admission = await autonomousBillingAdmission(env, organizationId);
    return { onPro: admission?.usagePlan === "max", haltReason: admission?.haltReason ?? null };
  } catch (error) {
    return { onPro: false, haltReason: error instanceof AutonomousBillingAdmissionError ? error.haltReason : null };
  }
}

/**
 * Why the organization's turns are refused, in one sentence, for a thread that is not in Slack (the app, the
 * desktop app, the API): the reason Slack's paywall (slack/billing-notices.ts) leads with, without its button; the two change together.
 */
export function outOfCreditsReason(onPro = false, haltReason: string | null = null): string {
  switch (haltReason) {
    case "trial_days":
      return "Your 3-day trial has ended.";
    case "trial_minutes":
      return "You've used your trial's 600 work minutes.";
    case "trial_tokens":
      return "You've used your trial's model credit.";
    case "credits_empty":
      return "You've used this month's work minutes and your credits.";
    case "payment":
      return "Your last payment didn't go through.";
    case "no_plan":
      return "This workspace has no plan yet.";
    case "lapsed":
      return "Your plan has ended.";
  }
  return onPro ? "You've used this month's Pro credits." : "You've used your free credits.";
}
