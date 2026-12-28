import assert from "node:assert/strict";
import test from "node:test";

import type { CreditsStatus } from "./api.js";
import {
  creditsFooter,
  creditsSummary,
  formatBilling,
  maxPriceText,
  upgradePlanLabel,
  upgradeUrlFor,
} from "./billing.js";

const base: CreditsStatus = {
  usagePlan: "base",
  creditsRemainingCents: 340,
  lowCreditThresholdCents: 150,
  isLow: false,
  isHalted: false,
  billingUrl: "https://app.opencomputer.dev/billing",
  upgradeUrl: "https://app.opencomputer.dev/billing?plan=max",
  plans: [{ id: "max", name: "Max", priceUsd: 200, creditsUsd: 2000 }],
};

const neverPaid: CreditsStatus = {
  ...base,
  plans: [{ id: "max", name: "Max", priceUsd: 200, creditsUsd: 2000, firstMonthPriceUsd: 20 }],
};

test("run footer nudges free orgs, warns when low, and is silent for healthy paid plans", () => {
  assert.match(creditsFooter(base), /3.4 free credits left/);
  assert.match(creditsFooter(base), /plan=max/);
  assert.match(creditsFooter(base), /Max \(\$200\/mo\)/);
  assert.match(creditsFooter(neverPaid), /Max \(\$20 the first month, then \$200\/mo\)/);
  assert.match(
    creditsFooter({ ...base, creditsRemainingCents: 90, isLow: true }),
    /running low/,
  );
  assert.match(
    creditsFooter({ ...base, creditsRemainingCents: 0, isHalted: true }),
    /You've used your free credits\. Upgrade to Max \(\$200\/mo\)/,
  );
  for (const status of [
    base,
    { ...base, isLow: true },
    { ...base, isHalted: true },
    { ...base, usagePlan: "pro" as const, isHalted: true },
  ]) {
    assert.doesNotMatch(creditsFooter(status), /\$20\/mo|top.?up|plan=pro/i);
  }
  // Max orgs are never offered an upgrade or a top-up.
  const maxHalted = creditsFooter({ ...base, usagePlan: "max", isHalted: true });
  assert.match(maxHalted, /renew/);
  assert.doesNotMatch(maxHalted, /upgrade|top.?up/i);
  assert.equal(
    creditsFooter({ ...base, usagePlan: "pro", creditsRemainingCents: 15_000 }),
    "",
  );
  assert.equal(creditsFooter(null), "");
});

test("json credits block carries a machine-readable warning", () => {
  assert.deepEqual(creditsSummary(base), {
    plan: "base",
    remainingCents: 340,
    upgradeUrl: base.upgradeUrl,
    billingUrl: base.billingUrl,
  });
  assert.equal(creditsSummary({ ...base, isLow: true })?.warning, "low_credits");
  assert.equal(
    creditsSummary({ ...base, isHalted: true })?.warning,
    "insufficient_credits",
  );
  assert.equal(creditsSummary(null), undefined);
});

const trial: CreditsStatus = { ...base, workMinutes: true, haltReason: null, billingWarning: null };

test("run footer names the work-minute halt and links Billing with no plan forced", () => {
  const cases: Record<string, RegExp> = {
    trial_days: /Your 3-day trial has ended\. Subscribe to Max \(\$20 the first month, then \$200\/mo\) to keep going/,
    trial_minutes: /trial's 600 work minutes/,
    trial_tokens: /trial's model credit/,
    credits_empty: /Buy credits or upgrade/,
    payment: /Update your payment method/,
    lapsed: /Your plan has ended\. Subscribe to Max to keep going/,
    no_plan:
      /This workspace has no plan\. Subscribe to Max \(\$20 the first month for a workspace that has never paid, then \$200\/mo\) to start/,
  };
  for (const [haltReason, copy] of Object.entries(cases)) {
    for (const usagePlan of ["base", "pro", "max"] as const) {
      const footer = creditsFooter({ ...trial, usagePlan, isHalted: true, haltReason });
      assert.match(footer, copy);
      assert.match(footer, /: https:\/\/app\.opencomputer\.dev\/billing\n$/);
      assert.doesNotMatch(footer, /plan=|top.?up/i);
    }
  }
  // The credit rule keeps its copy.
  assert.match(
    creditsFooter({ ...base, isHalted: true, haltReason: "credits_exhausted" }),
    /You've used your free credits/,
  );
});

test("run footer shows the pre-halt warning, and is otherwise quiet on work minutes", () => {
  assert.equal(creditsFooter(trial), "");
  assert.equal(creditsFooter({ ...trial, isLow: true }), "");
  assert.match(
    creditsFooter({ ...trial, billingWarning: "trial_minutes" }),
    /almost out of work minutes\. Subscribe to Max \(\$20 the first month, then \$200\/mo\) to keep going: https:\/\/app\.opencomputer\.dev\/billing/,
  );
  assert.match(creditsFooter({ ...trial, usagePlan: "pro", billingWarning: "allowance_80" }), /80% of this month's work minutes/);
  assert.match(creditsFooter({ ...trial, usagePlan: "max", billingWarning: "credits_low" }), /credits are running low/);
  assert.match(creditsFooter({ ...trial, usagePlan: "pro", billingWarning: "payment_failed" }), /payment didn't go through/);
  // An unknown warning from a newer API is ignored.
  assert.equal(creditsFooter({ ...trial, billingWarning: "something_new" }), "");

  const summary = creditsSummary({ ...trial, isLow: true, billingWarning: "trial_days" });
  assert.equal(summary?.warning, undefined);
  assert.equal(summary?.billingWarning, "trial_days");
  assert.equal(
    creditsSummary({ ...trial, isHalted: true, haltReason: "trial_minutes" })?.haltReason,
    "trial_minutes",
  );
  assert.match(formatBilling({ ...trial, billingWarning: "trial_days" }), /trial ends soon/);
  assert.match(formatBilling({ ...trial, isHalted: true, haltReason: "lapsed" }), /^Your plan has ended\./);
  assert.match(
    formatBilling({ ...trial, isHalted: true, haltReason: "no_plan" }),
    /^This workspace has no plan\. Subscribe to Max .* to start: https:\/\/app\.opencomputer\.dev\/billing/,
  );
});

test("billing table lists only Max unless the org is on Pro", () => {
  const free = formatBilling(base);
  assert.match(free, /Plan\s+Free/);
  assert.match(free, /Max\s+\$200\/mo — 2,000 credits every month/);
  assert.doesNotMatch(free, /\$20\/mo|top.?up|Pro/i);
  assert.match(formatBilling(neverPaid), /Max\s+\$20 the first month, then \$200\/mo/);

  const pro = formatBilling({
    ...base,
    usagePlan: "pro",
    plans: [
      { id: "pro", name: "Pro", priceUsd: 20, creditsUsd: 200 },
      { id: "max", name: "Max", priceUsd: 200, creditsUsd: 2000 },
    ],
  });
  assert.match(pro, /Plan\s+Pro \(\$20\/mo\)/);
  assert.match(pro, /Pro\s+\$20\/mo.*\(current\)/);
  assert.match(pro, /Upgrade:\s+\S+plan=max/);
});

test("Max is quoted at its first month only when the edge offers it", () => {
  assert.equal(maxPriceText(neverPaid), "$20 the first month, then $200/mo");
  assert.equal(maxPriceText(base), "$200/mo");
  assert.equal(maxPriceText(null), "$200/mo");
  assert.equal(upgradePlanLabel(neverPaid), "Max ($20 the first month, then $200/mo)");
  assert.equal(upgradePlanLabel(null), "Max ($200/mo)");
});

test("upgrade url falls back to the API origin when no credit status is available", () => {
  assert.equal(
    upgradeUrlFor(null, "https://app.opencomputer.dev/", "max"),
    "https://app.opencomputer.dev/billing?plan=max",
  );
  assert.equal(upgradeUrlFor(base, "https://x"), base.upgradeUrl);
});
