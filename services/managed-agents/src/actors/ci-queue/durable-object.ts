// CiQueueDurableObject (work 168 PR 4): one per organization, named by its id. It takes the
// organization's `workflow_job` events from the edge (ci-webhook.ts) and runs the CiRouter over its
// SQLite, the organization's Computer (ciPrepare, ciAsk, ciLease), its Account object (GitHub
// tokens), Org (the CI settings) and billing (the plan). Its alarm is the router's tick. Overflow is
// the cloud runner launcher where the CI_OVERFLOW_* settings are present, else unavailable.

import { DurableObject } from "cloudflare:workers";

import { computerOf, orgOf, type ActorEnv } from "../addresses.js";
import type { ManagedAgentBillingService } from "../../edge/billing-admission.js";
import type { CiJobEvent, CiJobOutcome, CiQueueRpc, CiQueueStatus } from "./contract.js";
import { GitHubCiApi } from "./github-runners.js";
import type { CiOverflowWiringEnv } from "../../ci-overflow/index.js";
import { ciQueueOverflow } from "./overflow-wiring.js";
import { BURST_UNITS, GUARANTEED_UNITS, eligibilityOf } from "./route.js";
import { CiRouter, IDLE_TICK_MS } from "./router.js";
import { CiJobStore } from "./store.js";

interface AccountMint {
  mintGitHubInstallationToken(input: { installationId: string; permissions?: Record<string, "read" | "write"> }): Promise<{ outcome: string; token?: string; message?: string }>;
}

export interface CiQueueEnv extends ActorEnv, CiOverflowWiringEnv {
  ACCOUNTS: DurableObjectNamespace;
  OPENCOMPUTER_BILLING?: ManagedAgentBillingService;
  /** The dashboard's origin, for the links a failed job carries. */
  OPENCOMPUTER_APP_URL?: string;
}

const DEFAULT_APP_URL = "https://app.opencomputer.dev";

/** The organization's usage plan from billing admission (as the Computer's resolvePlan reads it); unknown when billing does not say. */
export async function ciPlan(billing: ManagedAgentBillingService | undefined, accountId: string): Promise<{ known: boolean; usagePlan: string | null }> {
  if (!billing) return { known: false, usagePlan: null };
  try {
    const admission = await billing.checkAdmission(accountId);
    // `null` from a service that knows the field: no plan.
    const usagePlan = admission.usagePlan === null ? "base" : (admission.usagePlan ?? null);
    return { known: usagePlan !== null, usagePlan };
  } catch {
    return { known: false, usagePlan: null };
  }
}

const log = (level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>) => {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
};

export class CiQueueDurableObject extends DurableObject<CiQueueEnv> implements CiQueueRpc {
  private readonly store: CiJobStore;
  private routerOf: CiRouter | undefined;

  constructor(ctx: DurableObjectState, env: CiQueueEnv) {
    super(ctx, env);
    this.store = new CiJobStore(ctx.storage.sql);
  }

  async jobEvent(accountId: string, event: CiJobEvent): Promise<CiJobOutcome> {
    this.bind(accountId);
    const outcome = await this.router().event(event);
    await this.wakeAlarm();
    return outcome;
  }

  async status(): Promise<CiQueueStatus> {
    const now = new Date();
    return {
      slots: { guaranteed: GUARANTEED_UNITS, burst: BURST_UNITS, busy: this.store.usedUnits() },
      queued: this.store.count("queued"),
      // Billing's metered overflow; GET /computer/ci (ci-status.ts) puts it here.
      usage: { since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(), overflowMinutes: 0, overflowCents: 0 },
      jobs: this.store.recent(now.getTime()),
    };
  }

  override async alarm(): Promise<void> {
    if (!this.store.setting("accountId")) return;
    const next = await this.router().tick();
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** The first call names the organization; later ones must agree. */
  private bind(accountId: string): void {
    const bound = this.store.setting("accountId");
    if (bound && bound !== accountId) throw new Error(`this CI queue is ${bound}'s, not ${accountId}'s`);
    if (!bound) this.store.put("accountId", accountId);
  }

  /** The alarm routes: at once when a job waits (or a slot may have freed), else while anything is held. */
  private async wakeAlarm(): Promise<void> {
    const waiting = this.store.inState("queued").length > 0;
    const held = waiting || this.store.inState("assigned", "running", "rejecting", "overflow").length > 0 || this.store.withOverflow().length > 0;
    if (!held) return;
    const want = Date.now() + (waiting ? 0 : IDLE_TICK_MS);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > want) await this.ctx.storage.setAlarm(want);
  }

  private router(): CiRouter {
    if (this.routerOf) return this.routerOf;
    const accountId = this.store.setting("accountId")!;
    const env = this.env;
    const account = () => env.ACCOUNTS.getByName(accountId) as unknown as AccountMint;
    const github = new GitHubCiApi({
      mint: (installationId, permissions) => account().mintGitHubInstallationToken({ installationId, permissions }),
      cached: (key) => this.store.setting(key),
      cache: (key, value) => this.store.put(key, value),
      now: () => Date.now(),
      warn: (event, fields) => log("warn", event, { accountId, ...fields }),
    });
    this.routerOf = new CiRouter({
      store: this.store,
      accountId,
      github,
      computer: computerOf(env, accountId),
      eligibility: async () => {
        const [ci, plan] = await Promise.all([orgOf(env, accountId).ciSettings(), ciPlan(env.OPENCOMPUTER_BILLING, accountId)]);
        return { eligibility: eligibilityOf(ci, plan), overflowCapUsd: ci.overflowCapUsd };
      },
      overflow: ciQueueOverflow(env, github, log),
      appUrl: env.OPENCOMPUTER_APP_URL || DEFAULT_APP_URL,
      now: () => Date.now(),
      log,
    });
    return this.routerOf;
  }
}
