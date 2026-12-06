// The organization's own Anthropic API key: an admin connects one, and every
// session that runs on no member's subscription runs on it, before the
// platform's managed models (OpenRouter, or the shared Anthropic key).
//
// The order a session's credential is chosen in:
//   1. the session owner's Claude subscription (model-access overlay, `resolveClaude`);
//   2. this key, when an admin connected one;
//   3. the platform fallback (model-key.ts `managedModelRoute`);
//   4. a refusal that says why.
// Step 1 is the overlay's; 2 to 4 are the managed route the overlay falls back
// to (ModelAccessDeps.managedRoute) and the host takes as `models`.
//
// Invariants: the key is stored sealed (purpose `org-model-key`), never
// logged, never sent to the dashboard or a runner; only its last four
// characters are shown. It travels to the host as a route variable of profile
// `anthropic-key`, as the shared key does, and the proxy holds the value.

import type { RouteReason } from "./model-access.js";

/** What the dashboard sees of the organization's key: whether one is set, and its last four characters. */
export type OrgModelKeyView = { set: false } | { set: true; last4: string; setAt: string };

/** The credential a session's route spends, as `model.route_resolved` names it. */
export type RouteCredential = "personal_sub" | "org_api_key" | "platform_fallback" | "none";

export const ORG_MODEL_KEY_ERRORS = {
  format: { status: 422, code: "computer_org_key_format", message: "That's not an Anthropic API key. It starts with sk-ant-api." },
  forbidden: { status: 403, code: "computer_org_key_forbidden", message: "Only an organization admin can change the organization's API key" },
} as const;

/** The key as stored, or null when `raw` is not an Anthropic API key (a subscription token is refused: members connect those). */
export function parseOrgModelKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  return /^sk-ant-api\d{2}-[A-Za-z0-9_-]{20,300}$/.test(key) ? key : null;
}

/** The last four characters, the only part ever shown. */
export function last4(key: string): string {
  return key.slice(-4);
}

/**
 * The credential a delivered route spends. `reason` is the overlay's (`subscription` when the owner's seat
 * serves it); any other route that is not a refusal is the managed route, which is the organization's key
 * while one is set and the platform's otherwise.
 */
export function routeCredential(route: { mode: string }, reason: RouteReason | undefined, orgKeySet: boolean): RouteCredential {
  if (route.mode === "refuse") return "none";
  if (reason === "subscription") return "personal_sub";
  return orgKeySet ? "org_api_key" : "platform_fallback";
}
