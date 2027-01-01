// Billing clock (serverless-agents-ws 086, step 4): the halts that come from
// time passing rather than usage. A trial ends on day 3 and a failing payment
// halts after its grace even when the org does nothing, so the */5 cron
// re-projects the orgs whose clock has run out; projectOrg decides and halts.
// It also re-projects a trial reaching 1 day left that is not yet warned, so
// the trial_days warning goes out on time rather than on the next activity,
// and hourly one warned about minutes or credits, which the days can outrank.
// Recheck old minute halts and warnings against the live subscription so
// previously capped VMs recover even without a dashboard visit.
// An org that matches but stays
// unhalted (a credit-only signup before the Autumn trial plan exists) is
// re-projected every tick, so the batch takes the least recently updated rows
// first: projectOrg stamps updated_at, and such rows cannot starve the rest.

import { type AutumnEnv, PAYMENT_GRACE_DAYS, TRIAL_DAYS, TRIAL_WARN_AFTER_SEC, projectOrg } from "./autumn_webhook";

const DAY_SEC = 86_400;
// A trial in its last day already warned about minutes or credits is
// re-projected at most this often, so trial_days replaces that warning once the
// days left are the smaller share, even while the org is idle.
const WARNED_TRIAL_RECHECK_SEC = 3_600;
// Bounds one tick; the next tick continues.
const MAX_ORGS_PER_RUN = 50;

export async function runBillingClock(env: AutumnEnv, nowMs: number): Promise<number> {
  const nowSec = Math.floor(nowMs / 1000);
  const due = await env.OPENCOMPUTER_DB.prepare(
    `SELECT id FROM orgs
      WHERE billing_provider = 'autumn' AND (
        (usage_plan IN ('pro', 'max') AND
          (halt_reason = 'credits_empty' OR billing_warning IN ('allowance_80', 'credits_low')))
        OR (is_halted = 0 AND ((usage_plan = 'base' AND trial_started_at <= ?1) OR payment_past_due_at <= ?2
          OR (usage_plan = 'base' AND trial_started_at <= ?4
            AND (billing_warning IS NULL OR (billing_warning <> 'trial_days' AND updated_at <= ?5))))))
      ORDER BY updated_at
      LIMIT ?3`,
  )
    .bind(
      nowSec - TRIAL_DAYS * DAY_SEC,
      nowSec - PAYMENT_GRACE_DAYS * DAY_SEC,
      MAX_ORGS_PER_RUN,
      nowSec - TRIAL_WARN_AFTER_SEC,
      nowSec - WARNED_TRIAL_RECHECK_SEC,
    )
    .all<{ id: string }>();
  let projected = 0;
  for (const { id } of due.results ?? []) {
    try {
      await projectOrg(env, id);
      projected++;
    } catch (err) {
      console.error(`billing-clock: project ${id} failed`, err);
    }
  }
  return projected;
}
