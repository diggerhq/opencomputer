// The organization's own API keys, one per provider: an admin connects an
// Anthropic key for Claude Code and an OpenAI key for Codex, and every session
// that runs on no member's subscription runs on the one for its harness,
// before the platform's managed models (OpenRouter, or the shared Anthropic key).
//
// The order a Claude session's credential is chosen in:
//   1. the session owner's Claude subscription (model-access overlay, `resolveClaude`);
//   2. the Anthropic key, when an admin connected one;
//   3. the platform fallback (model-key.ts `managedModelRoute`);
//   4. a refusal that says why.
// Step 1 is the overlay's; 2 to 4 are the managed route the overlay falls back
// to (ModelAccessDeps.managedRoute) and the host takes as `models`. An
// organization that does not fall back to the platform (`!claude fallback
// none`) skips step 3 only: the overlay takes the key alone
// (ModelAccessDeps.orgClaudeRoute), and refuses without one.
//
// A Codex session's (overlay `resolveChatgpt`):
//   1. the session owner's ChatGPT subscription;
//   2. the OpenAI key, when an admin connected one (ModelAccessDeps.orgCodexRoute),
//      whatever the fallback policy;
//   3. Codex has no platform fallback of its own: a seat at its usage limit
//      runs Claude Code on the managed route when the policy falls back, as
//      before; anything else is
//   4. a refusal that says why.
// A guest's turn in a thread that runs on a member's seat is refused before
// either key: the keys stand in for a seat the owner lacks, not for one the
// poster may not use.
//
// Invariants: a key is stored sealed (purposes `org-model-key` and
// `org-openai-key`), never logged, never sent to the dashboard or a runner;
// only its last four characters are shown. It travels to the host as the
// route variable `token` of profile `anthropic-key` or `openai-key`, and the
// proxy holds the value.

import type { RouteReason } from "./model-access.js";
import { OPENAI_KEY_PROFILE } from "./model-key.js";

/** The providers an organization connects a key for; each serves one harness. */
export const ORG_KEY_PROVIDERS = ["anthropic", "openai"] as const;
export type OrgKeyProvider = (typeof ORG_KEY_PROVIDERS)[number];

export function isOrgKeyProvider(value: unknown): value is OrgKeyProvider {
  return (
    typeof value === "string" &&
    (ORG_KEY_PROVIDERS as readonly string[]).includes(value)
  );
}

/** What the dashboard sees of one of the organization's keys: whether one is set, and its last four characters. */
export type OrgModelKeyView =
  { set: false } | { set: true; last4: string; setAt: string };
export type OrgModelKeysView = Record<OrgKeyProvider, OrgModelKeyView>;

/** The credential a session's route spends, as `model.route_resolved` names it. */
export type RouteCredential =
  "personal_sub" | "org_api_key" | "platform_fallback" | "none";

export const ORG_MODEL_KEY_ERRORS = {
  format: {
    status: 422,
    code: "computer_org_key_format",
    message: "That's not an Anthropic API key. It starts with sk-ant-api.",
  },
  openaiFormat: {
    status: 422,
    code: "computer_org_key_format",
    message: "That's not an OpenAI API key. It starts with sk-.",
  },
  forbidden: {
    status: 403,
    code: "computer_org_key_forbidden",
    message: "Only an organization admin can change the organization's API key",
  },
} as const;

/**
 * The key as stored, or null when `raw` is not an API key of `provider`. Subscription logins are refused:
 * members connect those. Anthropic: `sk-ant-api…`, never a `sk-ant-oat…` setup token. OpenAI: a project,
 * service-account or legacy user key (`sk-proj-…`, `sk-svcacct-…`, `sk-…`), never a ChatGPT login (a JWT or
 * Codex's auth.json), an admin key (`sk-admin-…`, which cannot call models) or another provider's `sk-…`.
 */
export function parseOrgModelKey(
  raw: unknown,
  provider: OrgKeyProvider = "anthropic",
): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  if (provider === "anthropic")
    return /^sk-ant-api\d{2}-[A-Za-z0-9_-]{20,300}$/.test(key) ? key : null;
  if (/^sk-(ant|or|admin)-/.test(key)) return null;
  return /^sk-[A-Za-z0-9_-]{20,300}$/.test(key) ? key : null;
}

/** The last four characters, the only part ever shown. */
export function last4(key: string): string {
  return key.slice(-4);
}

/**
 * The credential a delivered route spends. `reason` is the overlay's (`subscription` when the owner's seat
 * serves it). The `openai-key` profile is only ever the organization's OpenAI key (a Codex session off its
 * owner's seat). Any other route that is not a refusal is the managed route, which is the organization's
 * Anthropic key while one is set (`orgKeySet`) and the platform's otherwise.
 */
export function routeCredential(
  route: { mode: string; profile?: string },
  reason: RouteReason | undefined,
  orgKeySet: boolean,
): RouteCredential {
  if (route.mode === "refuse") return "none";
  if (reason === "subscription") return "personal_sub";
  if (route.mode === "profile" && route.profile === OPENAI_KEY_PROFILE)
    return "org_api_key";
  return orgKeySet ? "org_api_key" : "platform_fallback";
}
