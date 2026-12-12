import { feature, item, plan, reward } from "atmn";

// This is the complete shared OpenComputer catalog. Keep existing production
// IDs and prices stable: atmn push reconciles the whole target environment, so
// omitting an existing resource can propose deleting or archiving it.

export const compute1gb = feature({
  id: "compute_1gb",
  name: "compute_1gb",
  type: "metered",
  consumable: true,
});

export const compute4gb = feature({
  id: "compute_4gb",
  name: "compute_4gb",
  type: "metered",
  consumable: true,
});

export const compute8gb = feature({
  id: "compute_8gb",
  name: "compute_8gb",
  type: "metered",
  consumable: true,
});

export const compute16gb = feature({
  id: "compute_16gb",
  name: "compute_16gb",
  type: "metered",
  consumable: true,
});

export const compute32gb = feature({
  id: "compute_32gb",
  name: "compute_32gb",
  type: "metered",
  consumable: true,
});

export const compute64gb = feature({
  id: "compute_64gb",
  name: "compute_64gb",
  type: "metered",
  consumable: true,
});

export const modelSpend = feature({
  id: "model_spend",
  name: "model_spend",
  type: "metered",
  consumable: true,
});

export const browserRuntime = feature({
  id: "browser_runtime",
  name: "browser_runtime",
  type: "metered",
  consumable: true,
});

export const diskOverageGbSeconds = feature({
  id: "disk_overage_gb_seconds",
  name: "disk_overage_gb_seconds",
  type: "metered",
  consumable: true,
});

export const agentRuntime = feature({
  id: "agent_runtime_2gb_1vcpu",
  name: "Agent runtime (2 GB / 1 vCPU)",
  type: "metered",
  consumable: true,
});

// Work minutes (serverless-agents-ws 086): turn time across @computer and
// automations, never idle VM time. Each plan includes a pool; past it, a
// minute draws $0.01 from prepaid credits.
export const workMinutes = feature({
  id: "work_minutes",
  name: "Work minutes",
  type: "metered",
  consumable: true,
});

// CI overflow (serverless-agents-ws work 168): GitHub Actions jobs run on cloud
// overflow runners when the org's computer has no free CI slot. One unit is one
// minute per 2 vCPU of the job's size (2x8 = 1, 4x16 = 2, 8x32 = 4 a minute),
// whole minutes per job; api-edge /internal/ci-usage tracks it against prepaid
// credits.
export const ciOverflowMinutes = feature({
  id: "ci_overflow_minutes",
  name: "CI overflow minutes (per 2 vCPU)",
  type: "metered",
  consumable: true,
});

// Entitlement gate for connecting an external Claude/Codex subscription
// (work 011). Boolean feature: present on a plan = allowed, absent = denied.
// Not metered and not part of the credit system; subscription-routed model
// inference carries no OpenComputer model charge by design.
export const byoModelSubscriptions = feature({
  id: "byo_model_subscriptions",
  name: "byo_model_subscriptions",
  type: "boolean",
});

export const credits = feature({
  id: "credits",
  name: "credits",
  type: "credit_system",
  creditSchema: [
    { meteredFeatureId: compute1gb.id, creditCost: 0.00001666666666 },
    { meteredFeatureId: compute4gb.id, creditCost: 0.00006666666664 },
    { meteredFeatureId: compute8gb.id, creditCost: 0.00013333333328 },
    { meteredFeatureId: compute16gb.id, creditCost: 0.00026666666656 },
    { meteredFeatureId: compute32gb.id, creditCost: 0.00053333333312 },
    { meteredFeatureId: compute64gb.id, creditCost: 0.00106666666624 },
    {
      meteredFeatureId: modelSpend.id,
      // The model meter submits provider spend in micro-dollars.
      creditCost: 0.000001,
    },
    { meteredFeatureId: browserRuntime.id, creditCost: 0.000133333333 },
    { meteredFeatureId: diskOverageGbSeconds.id, creditCost: 0.0000001 },
    {
      meteredFeatureId: agentRuntime.id,
      // $0.00315 per minute, billed in whole seconds.
      creditCost: 0.0000525,
    },
    {
      meteredFeatureId: workMinutes.id,
      // $0.01 per minute once the plan's included minutes are used.
      creditCost: 0.01,
    },
    {
      meteredFeatureId: ciOverflowMinutes.id,
      // $0.0012 per minute per 2 vCPU (4x16 tracks 2 a minute, 8x32 tracks 4).
      creditCost: 0.0012,
    },
  ],
});

export const base = plan({
  id: "base",
  name: "base",
  items: [
    item({
      featureId: credits.id,
      included: 10,
      reset: { interval: "one_off" },
    }),
  ],
});

export const topUp = plan({
  id: "top_up",
  name: "top_up",
  items: [
    item({
      featureId: credits.id,
      price: {
        amount: 1,
        billingUnits: 1,
        billingMethod: "prepaid",
        interval: "one_off",
      },
    }),
  ],
});

export const concurrencyPro = plan({
  id: "concurrency_pro",
  name: "concurrency_pro",
  addOn: true,
  price: { amount: 150, interval: "month" },
  items: [],
});

export const concurrencyPlus = plan({
  id: "concurrency_plus",
  name: "concurrency_plus",
  addOn: true,
  price: { amount: 500, interval: "month" },
  items: [],
});

export const concurrencyPlusPlus = plan({
  id: "concurrency_plus_plus",
  name: "concurrency_plus_plus",
  addOn: true,
  price: { amount: 1_000, interval: "month" },
  items: [],
});

// pro and max are versioned, not replaced (serverless-agents-ws 086): v1
// granted credits and stays on its existing subscribers until they are
// migrated; this version grants work minutes, and a minute past the pool
// draws $0.01 from credits. Push with --plan-intents create_version.
export const pro = plan({
  id: "pro",
  name: "Pro",
  description: "$20 per month with 2,000 work minutes.",
  group: "usage_plan",
  price: { amount: 20, interval: "month" },
  items: [
    item({
      featureId: workMinutes.id,
      included: 2_000,
      reset: { interval: "month" },
    }),
    item({
      featureId: byoModelSubscriptions.id,
    }),
  ],
});

export const max = plan({
  id: "max",
  name: "Max",
  description: "$200 per month with 25,000 work minutes.",
  group: "usage_plan",
  price: { amount: 200, interval: "month" },
  items: [
    item({
      featureId: workMinutes.id,
      included: 25_000,
      reset: { interval: "month" },
    }),
    item({
      featureId: byoModelSubscriptions.id,
    }),
  ],
});

// Work 169: Max is $20 the first month, then $200. A one-off $180 coupon on
// the first invoice; Stripe renews at the catalog price with nothing to revert.
export const maxFirstMonth = reward({
  id: "max_first_month",
  name: "Max first month $20",
  type: "fixed_discount",
  value: 180,
  duration: { type: "one_off" },
  planIds: ["max"],
});

// Work-minute trial (serverless-agents-ws 086). Autumn attached it to every
// new customer, in place of base; the edge records the start and enforces
// the day-3 end. Credits come from top_up in $10 / $50 / $200 packs.
//
// No trial for new customers (serverless-agents-ws 169): autoEnable is off, so
// a new customer, and a paid plan that ends, has no plan, and the edge halts
// it as no_plan until it subscribes to Max. The plan stays declared (as pro
// does) so a push archives nothing that existing customers hold, and orgs
// mid-trial finish theirs. Push with the edge deploy that writes the no_plan
// halt at signup; rollback is that deploy reverted and autoEnable pushed back.

export const trial = plan({
  id: "trial",
  name: "Trial",
  autoEnable: false,
  description: "3 days, 600 work minutes and $10 of model credits.",
  group: "usage_plan",
  items: [
    item({
      featureId: workMinutes.id,
      included: 600,
      reset: { interval: "one_off" },
    }),
    item({
      featureId: credits.id,
      included: 10,
      reset: { interval: "one_off" },
    }),
    item({
      featureId: byoModelSubscriptions.id,
    }),
  ],
});
