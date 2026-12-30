// The model credentials Claude Code on the computer runs with (work 052).
//
// Serverless agents' managed inference spends the organization's own
// OpenRouter key, which the public edge creates per organization
// (opencomputer api-edge model_billing.ts, `enableManagedBilling`) and hands
// to bluecode over `/internal/managed-credential`, signed with
// OC_MANAGED_CRED_HMAC_SECRET; the AccountDurableObject keeps it encrypted
// (`managed_model_credentials`, provider `openrouter`). The edge's metering
// cron reads that key's spend into `model_spend`, so a computer that uses the
// same key is metered the same way with nothing new on the edge.
//
// Claude Code reaches OpenRouter through its Anthropic-compatible API: the
// host gets `anthropicApiKey = <org key>` and
// `anthropicBaseUrl = https://openrouter.ai/api` (Calvin sets
// ANTHROPIC_BASE_URL for its runners from it).
//
// The key exists once the organization has used managed models; the public
// edge creates it lazily on the first managed session. An organization with
// none gets it the same way sessions-api's `ensureManagedProvisioned` gets it:
// POST `/internal/model-billing/enable` on the public edge, signed
// `${ts}.${body}` with OC_MANAGED_CRED_HMAC_SECRET (the route accepts that
// scoped secret for `enable`). Until it lands the computer falls back to the
// shared COMPUTER_ANTHROPIC_API_KEY and logs `computer.model_key_fallback`.
// Key values are never logged. A subscription seat is never shared this way:
// the shared Claude OAuth token fallback went in work 097.
//
// Protocol 5 (work 097, design C2 and C8): the key no longer travels in the
// host's credentials. It is a variable of a model route, `managedModelRoute`:
// profile `openrouter` for the organization's key, `anthropic-key` for the
// shared one; the host's model proxy holds the value and the runner never
// sees it. `modelCredentials` is protocol 4's and goes with it.

import { hmacSha256Hex } from "../../../../edge/runtime-usage.js";
import { sha256Hex } from "../../../../crypto/seal.js";
import type { CalvinHostCredentials } from "../../../../host-protocol/credentials.js";
import type { ModelProfile, ModelRoute } from "../../../../host-protocol/model.js";

export const MANAGED_MODEL_PROVIDER = "openrouter";
/**
 * The model the computer runs on the organization's credits, by name, for
 * the dashboard (`agent.managedModel` in GET /v1/computer, work 081). The
 * computer's model is chosen by calvin (`DEFAULT_MODEL` in calvin
 * `src/tiers.ts`), which blue can't import: the two change together, by
 * convention. The right fix is the host reporting its model in `hello`.
 */
export const MANAGED_MODEL_NAME = "Claude Opus 5.5";
export const MANAGED_ANTHROPIC_BASE_URL = "https://openrouter.ai/api";
export const MODEL_BILLING_ENABLE_PATH = "/internal/model-billing/enable";
const ENABLE_TIMEOUT_MS = 15_000;

export type ModelCredentials = Pick<CalvinHostCredentials, "anthropicApiKey" | "anthropicBaseUrl">;

export interface SharedModelEnv {
  COMPUTER_ANTHROPIC_API_KEY?: string;
}

/** The organization's key with OpenRouter's base URL, or the shared API key. */
export function modelCredentials(organizationKey: string | null, env: SharedModelEnv): { credentials: ModelCredentials; fallback: boolean } {
  if (organizationKey) {
    return { credentials: { anthropicApiKey: organizationKey, anthropicBaseUrl: MANAGED_ANTHROPIC_BASE_URL }, fallback: false };
  }
  if (env.COMPUTER_ANTHROPIC_API_KEY) return { credentials: { anthropicApiKey: env.COMPUTER_ANTHROPIC_API_KEY }, fallback: true };
  return { credentials: {}, fallback: true };
}

/** The profile that spends the organization's key, and the one that spends the shared key (the proxy's default profiles). */
export const MANAGED_MODEL_PROFILE = "openrouter";
export const SHARED_KEY_PROFILE = "anthropic-key";
/** The proxy's profile for a Claude subscription's OAuth token (computer/modelproxy/profiles/default.json). */
export const CLAUDE_OAUTH_PROFILE = "claude-oauth";
/** The profile that spends an OpenAI API key for Codex: only ever the organization's own (org-model-key.ts). */
export const OPENAI_KEY_PROFILE = "openai-key";
/**
 * The profile that spends a ChatGPT login for Codex (vars `token`, `accountId`). Only hosted computers list it
 * (opencomputer-deploy's modelproxy profiles); members' seats use it there, and so does an organization's
 * ChatGPT fallback.
 */
export const CHATGPT_PROFILE = "chatgpt";

/** What a thread hears when its computer has no managed credential at all; the host says the same of a session with no route. */
export const NO_MODEL_CREDENTIAL = "No model credential is configured for this computer.";

/**
 * Why a free organization (trial, or no plan) gets no managed models
 * (2026-12-01): the managed path is for Pro and Max; a trial runs on the
 * member's own Claude or ChatGPT plan. Its sessions on a subscription are not
 * affected; this is only the managed route.
 */
export function freePlanRefusal(origin: string): string {
  return `This organization has no Claude or ChatGPT plan connected, and OpenComputer's models need a paid plan. Connect your Claude or ChatGPT plan, or pick a plan at ${origin}/billing.`;
}

/** The same for a published bot, which runs on what its organization has or on its owner's plan, and on nobody else's. */
export const BOT_FREE_PLAN_REFUSAL = "This bot has no model to run on: no plan or API key of its organization's can serve it now, its organization has no credits for OpenComputer's models, and no plan of its owner's can serve it either.";

/** To a published bot's turn whose owner's plan stopped serving while it ran. */
export const BOT_PLAN_ENDED_REFUSAL = "This bot has no model to run on: the plan it ran on cannot serve it now. Send your message again to have it look for another.";

/**
 * A credential's `key` when its author has no better name (design C2): the
 * first 16 hex digits of sha256 over the profile, then every variable as
 * `name=value` in name order, joined by NUL. It names the credential without
 * revealing it, for high-entropy values only.
 */
export async function modelKey(profile: string, vars: Record<string, string>): Promise<string> {
  const names = Object.keys(vars).sort();
  return (await sha256Hex([profile, ...names.map((name) => `${name}=${vars[name]}`)].join("\0"))).slice(0, 16);
}

/** Whether a host lists `profile`. `profiles` undefined: its hello never listed any, so the host answers for itself. */
export function listsProfile(profiles: readonly ModelProfile[] | undefined, profile: string): boolean {
  return !profiles || profiles.some((p) => p.name === profile);
}

/** The route for `profile` with `vars`; a refusal when the host does not list the profile. */
async function profileRoute(profiles: readonly ModelProfile[] | undefined, profile: string, vars: Record<string, string>): Promise<ModelRoute> {
  if (!listsProfile(profiles, profile)) return { mode: "refuse", reason: `This computer has no model profile \`${profile}\`.` };
  return { mode: "profile", profile, vars, key: await modelKey(profile, vars) };
}

/** The proxy profile that spends the organization's key: hosted keys are OpenRouter's; a self-hosted gateway's (selfhost/account.ts) is Anthropic's, an API key or a Claude subscription token. */
export function organizationKeyProfile(key: string): string {
  if (key.startsWith("sk-ant-oat")) return CLAUDE_OAUTH_PROFILE;
  if (key.startsWith("sk-ant-")) return SHARED_KEY_PROFILE;
  return MANAGED_MODEL_PROFILE;
}

/**
 * Protocol 5's `modelCredentials`: the managed route of a host that lists `profiles`, and whether it is the shared key's.
 * `freePlan`: why the platform's models are refused, on the free plan.
 * `orgApiKey`, the serving Anthropic fallback an admin connected (org-model-key.ts), an API key or a Claude
 * subscription's token, comes first, on any plan: the organization pays Anthropic for it, so the free plan's
 * refusal of the platform's models does not apply.
 */
export async function managedModelRoute(
  organizationKey: string | null,
  env: SharedModelEnv,
  profiles: readonly ModelProfile[] | undefined,
  freePlan?: string,
  orgApiKey?: string | null,
): Promise<{ route: ModelRoute; fallback: boolean }> {
  if (orgApiKey) return { route: await profileRoute(profiles, anthropicFallbackProfile(orgApiKey), { token: orgApiKey }), fallback: false };
  if (freePlan) return { route: { mode: "refuse", reason: freePlan }, fallback: false };
  if (organizationKey) return { route: await profileRoute(profiles, organizationKeyProfile(organizationKey), { token: organizationKey }), fallback: false };
  if (env.COMPUTER_ANTHROPIC_API_KEY) return { route: await profileRoute(profiles, SHARED_KEY_PROFILE, { token: env.COMPUTER_ANTHROPIC_API_KEY }), fallback: true };
  return { route: { mode: "refuse", reason: NO_MODEL_CREDENTIAL }, fallback: true };
}

/** The proxy profile that spends an Anthropic fallback (org-model-key.ts): a subscription's token goes as OAuth, a key as an API key. */
export function anthropicFallbackProfile(value: string): string {
  return value.startsWith("sk-ant-oat") ? CLAUDE_OAUTH_PROFILE : SHARED_KEY_PROFILE;
}

/**
 * A Claude session's route on the organization's serving Anthropic fallback (org-model-key.ts) and nothing
 * else; undefined without one. `managedModelRoute` puts it first too, but falls back to the platform's models.
 */
export async function orgClaudeRoute(profiles: readonly ModelProfile[] | undefined, anthropicKey: string | null): Promise<ModelRoute | undefined> {
  if (!anthropicKey) return undefined;
  return profileRoute(profiles, anthropicFallbackProfile(anthropicKey), { token: anthropicKey });
}

/**
 * The route key of an organization's ChatGPT fallback: its access token changes with every refresh, so the key
 * names the fallback instead, and health reports keep finding it.
 */
export function chatgptFallbackKey(id: string): Promise<string> {
  return modelKey(CHATGPT_PROFILE, { fallback: id });
}

/** The serving OpenAI fallback as `orgCodexRoute` takes it: an API key, or a ChatGPT login's access token and account. */
export type OrgCodexCredential = string | { id: string; token: string; accountId: string };

/**
 * A Codex session's route on the organization's serving OpenAI fallback (org-model-key.ts); undefined without
 * one, or when the host's hello does not list its profile: `openai-key` for an API key (a host that lists none
 * predates Codex), `chatgpt` for a ChatGPT login (hosted computers only).
 */
export async function orgCodexRoute(profiles: readonly ModelProfile[] | undefined, credential: OrgCodexCredential | null | undefined): Promise<ModelRoute | undefined> {
  if (!credential) return undefined;
  if (typeof credential !== "string") {
    if (!profiles?.some((p) => p.name === CHATGPT_PROFILE)) return undefined;
    return { mode: "profile", profile: CHATGPT_PROFILE, vars: { token: credential.token, accountId: credential.accountId }, key: await chatgptFallbackKey(credential.id) };
  }
  if (!profiles?.some((p) => p.name === OPENAI_KEY_PROFILE)) return undefined;
  return profileRoute(profiles, OPENAI_KEY_PROFILE, { token: credential });
}

export interface ProvisionEnv {
  OPENCOMPUTER_APP_URL?: string;
  OC_MANAGED_CRED_HMAC_SECRET?: string;
}

export type ProvisionOutcome = "requested" | "not_configured" | "failed";

/**
 * Asks the public edge to create the organization's managed key. The edge
 * binds it back to this Worker (`/internal/managed-credential`) before it
 * answers, so on "requested" the key can be resolved from the account.
 */
export async function requestManagedModelKey(env: ProvisionEnv, organizationId: string, fetcher: typeof fetch = fetch): Promise<ProvisionOutcome> {
  if (!env.OPENCOMPUTER_APP_URL || !env.OC_MANAGED_CRED_HMAC_SECRET) return "not_configured";
  const body = JSON.stringify({ org_id: organizationId });
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const signature = await hmacSha256Hex(env.OC_MANAGED_CRED_HMAC_SECRET, `${timestamp}.${body}`);
  try {
    const response = await fetcher(new URL(MODEL_BILLING_ENABLE_PATH, env.OPENCOMPUTER_APP_URL), {
      method: "POST",
      headers: { "content-type": "application/json", "X-Timestamp": timestamp, "X-Signature": signature },
      body,
      signal: AbortSignal.timeout(ENABLE_TIMEOUT_MS),
    });
    if (response.ok) return "requested";
    // A halted free organization answers 500 {status: "halted"}; its messages are refused by the credit gate anyway.
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    console.warn(JSON.stringify({ level: "warn", event: "computer.model_key_provision_failed", orgId: organizationId, status: response.status, detail }));
    return "failed";
  } catch (error) {
    console.warn(
      JSON.stringify({ level: "warn", event: "computer.model_key_provision_failed", orgId: organizationId, error: error instanceof Error ? error.message : String(error) }),
    );
    return "failed";
  }
}
