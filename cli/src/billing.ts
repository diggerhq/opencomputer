import type { CreditsStatus, OpenComputerClient } from "./api.js";

// Cents of usage per credit (1 credit = $1 in the Autumn catalog today).
const CENTS_PER_CREDIT = 100;

/** Credit count for display; balances are shown as credits, never dollars. */
export function formatCreditCount(cents: number): string {
  return (cents / CENTS_PER_CREDIT).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

// The plan on sale is Max: $20 the first month for a workspace that has never
// paid, then $200/mo (serverless-agents-ws 169). Pro ($20/mo) is no longer
// sold; orgs already on it still see it.
export const UPGRADE_PLAN = "max" as const;
const MAX_PRICE_USD = 200;

const PLAN_LABEL: Record<CreditsStatus["usagePlan"], string> = {
  base: "Free",
  pro: "Pro ($20/mo)",
  max: `Max ($${MAX_PRICE_USD}/mo)`,
};

const PLAN_NAME: Record<"pro" | "max", string> = {
  pro: "Pro",
  max: "Max",
};

/**
 * Max's price for this org: "$20 the first month, then $200/mo" when the edge
 * says the first month applies (credits status `firstMonthPriceUsd`, sent only
 * to orgs that have never paid), else "$200/mo".
 */
export function maxPriceText(status: CreditsStatus | null | undefined): string {
  const max = status?.plans.find((p) => p.id === UPGRADE_PLAN);
  const monthly = max?.priceUsd ?? MAX_PRICE_USD;
  return max?.firstMonthPriceUsd != null
    ? `$${max.firstMonthPriceUsd} the first month, then $${monthly}/mo`
    : `$${monthly}/mo`;
}

/** "Max ($20 the first month, then $200/mo)" or "Max ($200/mo)". */
export function upgradePlanLabel(status: CreditsStatus | null | undefined): string {
  return `Max (${maxPriceText(status)})`;
}

// A trial org has never paid, so its halt and warning copy quotes the first
// month without asking the edge.
const TRIAL_ACTION = "Subscribe to Max ($20 the first month, then $200/mo) to keep going";

// Work-minute pricing (serverless-agents-ws 086): why an org is halted, by the
// edge's halt_reason, and what to do, always on the Billing page. The credit
// rule ("credits_exhausted", or an older API with no reason) keeps the copy
// below.
const PAYWALL: Record<string, { why: string; action: string }> = {
  trial_days: { why: "Your 3-day trial has ended.", action: TRIAL_ACTION },
  trial_minutes: { why: "You've used your trial's 600 work minutes.", action: TRIAL_ACTION },
  trial_tokens: { why: "You've used your trial's model credit.", action: TRIAL_ACTION },
  credits_empty: {
    why: "You've used this month's work minutes and your credits.",
    action: "Buy credits or upgrade to keep going",
  },
  payment: { why: "Your last payment didn't go through.", action: "Update your payment method to keep going" },
  // No plan and no trial (work 169): a new workspace, which gets the first
  // month at $20, or one whose plan ended, which doesn't.
  no_plan: {
    why: "This workspace has no plan.",
    action: "Subscribe to Max ($20 the first month for a workspace that has never paid, then $200/mo) to start",
  },
  // A lapsed org paid before, so the first month may not apply: no price.
  // What no_plan replaced; an org projected before 169 may still report it.
  lapsed: { why: "Your plan has ended.", action: "Subscribe to Max to keep going" },
};

/** The paywall for a work-minute halt reason; undefined for the credit rule. */
export function paywallFor(reason: string | null | undefined): { why: string; action: string } | undefined {
  return reason && Object.hasOwn(PAYWALL, reason) ? PAYWALL[reason] : undefined;
}

// Before the stop: orgs.billing_warning, by reason.
const WARNINGS: Record<string, string> = {
  trial_minutes: `Your trial is almost out of work minutes. ${TRIAL_ACTION}`,
  trial_days: `Your 3-day trial ends soon. ${TRIAL_ACTION}`,
  trial_tokens: `Your trial's model credit is almost used. ${TRIAL_ACTION}`,
  allowance_80: "You've used 80% of this month's work minutes. Buy credits or upgrade so work doesn't stop",
  credits_low: "Your credits are running low. Buy credits so work doesn't stop",
  payment_failed: "Your last payment didn't go through. Update your payment method so work doesn't stop",
};

export function billingWarningText(reason: string | null | undefined): string | undefined {
  return reason && Object.hasOwn(WARNINGS, reason) ? WARNINGS[reason] : undefined;
}

/** Human-readable summary for `opencomputer billing`. */
export function formatBilling(status: CreditsStatus): string {
  const paywall = status.isHalted ? paywallFor(status.haltReason) : undefined;
  const warning = status.isHalted ? undefined : billingWarningText(status.billingWarning);
  const lines = [
    ...(paywall ? [`${paywall.why} ${paywall.action}: ${status.billingUrl}`, ""] : []),
    ...(warning ? [`${warning}: ${status.billingUrl}`, ""] : []),
    `Plan          ${PLAN_LABEL[status.usagePlan]}`,
    `Credits left  ${formatCreditCount(status.creditsRemainingCents)}${
      status.isHalted ? " (exhausted — sessions paused)" : status.isLow ? " (running low)" : ""
    }`,
    "",
    "Plans:",
    ...status.plans.map(
      (p) =>
        `  ${(p.name ?? PLAN_NAME[p.id]).padEnd(12)} ${p.firstMonthPriceUsd != null ? `$${p.firstMonthPriceUsd} the first month, then ` : ""}$${p.priceUsd}/mo — ${p.creditsUsd.toLocaleString("en-US")} credits every month` +
        (p.id === status.usagePlan ? "  (current)" : ""),
    ),
    "",
    ...(status.usagePlan === UPGRADE_PLAN
      ? [`Billing:      ${status.billingUrl}`]
      : [`Upgrade:      ${status.upgradeUrl}`]),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * One-line footer after a `run`. Empty when the org is on a paid plan with a
 * healthy balance so paying customers aren't nagged.
 */
export function creditsFooter(status: CreditsStatus | null): string {
  if (!status) return "";
  if (status.isHalted) {
    const paywall = paywallFor(status.haltReason);
    if (paywall) return `\n${paywall.why} ${paywall.action}: ${status.billingUrl}\n`;
  } else {
    const warning = billingWarningText(status.billingWarning);
    if (warning) return `\n${warning}: ${status.billingUrl}\n`;
  }
  // Work-minute orgs hear from billing only through the warnings above.
  if (status.workMinutes) return "";
  const left = formatCreditCount(status.creditsRemainingCents);
  const onMax = status.usagePlan === UPGRADE_PLAN;
  const upgradeTo = upgradePlanLabel(status);
  if (status.isHalted) {
    if (onMax) {
      return `\nThis month's Max credits are used up; they renew next billing period: ${status.billingUrl}\n`;
    }
    return (
      `\n${status.usagePlan === "base" ? "You've used your free credits." : "You've used this month's credits."} ` +
      `Upgrade to ${upgradeTo} to keep going: ${status.upgradeUrl}\n`
    );
  }
  if (status.isLow) {
    if (onMax) return `\n${left} credits left this month (running low).\n`;
    return `\n${left} credits left (running low). Upgrade to ${upgradeTo}: ${status.upgradeUrl}\n`;
  }
  if (status.usagePlan === "base") {
    return `\n${left} free credits left · upgrade to ${upgradeTo}: ${status.upgradeUrl}\n`;
  }
  return "";
}

/** Machine-readable `credits` block appended to `--json` results. */
export interface CreditsSummary {
  plan: CreditsStatus["usagePlan"];
  remainingCents: number;
  warning?: "insufficient_credits" | "low_credits";
  /** Why the org is halted, on work-minute pricing (orgs.halt_reason). */
  haltReason?: string;
  /** The pre-halt warning (trial_minutes, allowance_80, credits_low, ...). */
  billingWarning?: string;
  upgradeUrl: string;
  billingUrl: string;
}

export function creditsSummary(
  status: CreditsStatus | null,
): CreditsSummary | undefined {
  if (!status) return undefined;
  const warning = status.isHalted
    ? "insufficient_credits"
    : status.isLow && !status.workMinutes
      ? "low_credits"
      : undefined;
  return {
    plan: status.usagePlan,
    remainingCents: status.creditsRemainingCents,
    ...(warning ? { warning } : {}),
    ...(status.isHalted && status.haltReason ? { haltReason: status.haltReason } : {}),
    ...(!status.isHalted && status.billingWarning ? { billingWarning: status.billingWarning } : {}),
    upgradeUrl: status.upgradeUrl,
    billingUrl: status.billingUrl,
  };
}

/** Best-effort fetch: billing must never fail an otherwise successful command. */
export async function fetchCredits(
  client: OpenComputerClient,
  display = false,
): Promise<CreditsStatus | null> {
  try {
    return await client.credits(display);
  } catch {
    return null;
  }
}

export function upgradeUrlFor(
  status: CreditsStatus | null,
  apiUrl: string,
  plan: typeof UPGRADE_PLAN = UPGRADE_PLAN,
): string {
  const base = status?.billingUrl ?? `${apiUrl.replace(/\/$/, "")}/billing`;
  return `${base}?plan=${plan}`;
}
