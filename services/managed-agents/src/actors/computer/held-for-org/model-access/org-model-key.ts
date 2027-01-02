// The organization's own model credentials (work 164): per provider, an
// ordered list of fallbacks an admin connects, each an API key or an
// organization-owned subscription: a Claude setup token, or a ChatGPT login
// for Codex (work 164 follow-up), connected with a `model connect` code
// (model-access.ts `mintOrgFallback`) and kept refreshed by the hosted
// overlay (`ModelAccess.orgCodex`). Every session that runs on
// no member's subscription runs on the first healthy fallback for its
// harness, before the platform's managed models (OpenRouter, or the shared
// Anthropic key).
//
// The order a Claude session's credential is chosen in:
//   1. the session owner's Claude subscription (model-access overlay, `resolveClaude`);
//   2. the first healthy Anthropic fallback, when an admin connected any;
//   3. the platform fallback (model-key.ts `managedModelRoute`);
//   4. a refusal that says why.
// Step 1 is the overlay's; 2 to 4 are the managed route the overlay falls back
// to (ModelAccessDeps.managedRoute) and the host takes as `models`. An
// organization that does not fall back to the platform (`!claude fallback
// none`) skips step 3 only: the overlay takes the fallback alone
// (ModelAccessDeps.orgClaudeRoute), and refuses without one.
//
// A Codex session's (overlay `resolveChatgpt`):
//   1. the session owner's ChatGPT subscription;
//   2. the first healthy OpenAI fallback (ModelAccessDeps.orgCodexRoute),
//      whatever the fallback policy;
//   3. Codex has no platform fallback of its own: a seat at its usage limit
//      runs Claude Code on the managed route when the policy falls back, as
//      before; anything else is
//   4. a refusal that says why.
// A guest's turn in a thread that runs on a member's seat is refused before
// either: the fallbacks stand in for a seat the owner lacks, not for one the
// poster may not use.
//
// Healthy: not rejected (a 401 marks it invalid until an admin removes it;
// on a ChatGPT login it asks for a refresh first, and only a refused refresh
// marks it invalid) and not rate-limited (a 429 skips it until its limit
// resets). The upstream's
// answers arrive as the proxy's `model-observed` (`observedFallbackHealth`).
// All of them unhealthy is step 3, as if none were set.
//
// Invariants: a credential is stored sealed (purpose `org-model-fallback`),
// never logged, never sent to the dashboard or a runner; only its last four
// characters are shown (of a ChatGPT login, the account id's). It travels to
// the host as the route variable `token` of profile `anthropic-key`,
// `claude-oauth` or `openai-key`, or as `token` and `accountId` of `chatgpt`
// (the access token only: the refresh token never leaves the object), and
// the proxy holds the value.

import type { RouteReason } from "./model-access.js";
import { CHATGPT_PROFILE, OPENAI_KEY_PROFILE } from "./model-key.js";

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
  "personal_sub" | "org_api_key" | "org_subscription" | "platform_fallback" | "none";

export const ORG_MODEL_KEY_ERRORS = {
  format: {
    status: 422,
    code: "computer_org_key_format",
    message:
      "That's not an Anthropic API key. Anthropic keys start with sk-ant-.",
  },
  openaiFormat: {
    status: 422,
    code: "computer_org_key_format",
    message: "That's not an OpenAI API key. OpenAI keys start with sk-.",
  },
  forbidden: {
    status: 403,
    code: "computer_org_key_forbidden",
    message: "Only an organization admin can change the organization's API key",
  },
  subscriptionFormat: {
    status: 422,
    code: "computer_org_key_format",
    message:
      "That's not a Claude subscription token. Run `claude setup-token` and paste the sk-ant-oat token it prints.",
  },
  subscriptionProvider: {
    status: 422,
    code: "computer_org_fallback_kind",
    message: "A ChatGPT subscription is connected with `opencomputer model connect codex`, not pasted.",
  },
  rejected: {
    status: 422,
    code: "computer_org_fallback_rejected",
    message: "Anthropic rejected that key. Check that it was copied whole and is still active in the Anthropic Console.",
  },
  openaiRejected: {
    status: 422,
    code: "computer_org_fallback_rejected",
    message: "OpenAI rejected that key. Check that it was copied whole and is still active on the OpenAI platform.",
  },
  label: {
    status: 422,
    code: "computer_org_fallback_label",
    message: "Give the fallback a name of up to 60 characters.",
  },
  unknown: {
    status: 404,
    code: "computer_org_fallback_unknown",
    message: "That fallback doesn't exist anymore.",
  },
  order: {
    status: 422,
    code: "computer_org_fallback_order",
    message: "The new order must list every fallback of the provider once.",
  },
  full: {
    status: 422,
    code: "computer_org_fallback_full",
    message: "An organization can have up to 10 fallbacks per agent.",
  },
  chatgptLogin: {
    status: 422,
    code: "computer_org_key_format",
    message: "That ChatGPT login is incomplete. Run `opencomputer model connect codex` again.",
  },
  connectUnavailable: {
    status: 404,
    code: "not_available",
    message: "Subscriptions can't be connected with a command on this computer; paste a Claude setup token instead.",
  },
} as const;

/**
 * The key as stored, or null when `raw` does not look like an API key of `provider`. Deliberately loose:
 * Anthropic issues keys under several `sk-ant-…` prefixes and OpenAI under several `sk-…` ones, so the check
 * is the prefix, one token of printable characters and a sane length; the provider is the judge of the rest.
 */
export function parseOrgModelKey(
  raw: unknown,
  provider: OrgKeyProvider = "anthropic",
): string | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  return ORG_KEY_FORMATS[provider].test(key) ? key : null;
}

/** Prefix, then 16 to 400 printable ASCII characters with no spaces. */
const ORG_KEY_FORMATS: Record<OrgKeyProvider, RegExp> = {
  anthropic: /^sk-ant-[\x21-\x7e]{16,400}$/,
  openai: /^sk-[\x21-\x7e]{16,400}$/,
};

/** The last four characters, the only part ever shown. */
export function last4(key: string): string {
  return key.slice(-4);
}

/**
 * The credential a delivered route spends. `reason` is the overlay's (`subscription` when the owner's seat
 * serves it). The `openai-key` profile is only ever an OpenAI fallback (a Codex session off its owner's
 * seat). Any other route that is not a refusal is the managed route, which is the organization's serving
 * Anthropic fallback (`orgServing`, its kind) while one is healthy and the platform's otherwise.
 */
export function routeCredential(
  route: { mode: string; profile?: string },
  reason: RouteReason | undefined,
  orgServing: OrgFallbackKind | undefined,
): RouteCredential {
  if (route.mode === "refuse") return "none";
  if (reason === "subscription") return "personal_sub";
  if (route.mode === "profile" && route.profile === OPENAI_KEY_PROFILE)
    return "org_api_key";
  // A ChatGPT route that is not the owner's seat is the organization's ChatGPT fallback.
  if (route.mode === "profile" && route.profile === CHATGPT_PROFILE)
    return "org_subscription";
  if (orgServing === "subscription") return "org_subscription";
  return orgServing ? "org_api_key" : "platform_fallback";
}

// ------------------------------------------------------------------ fallbacks (work 164)

export type OrgFallbackKind = "api_key" | "subscription";
export const ORG_FALLBACK_KINDS: readonly OrgFallbackKind[] = ["api_key", "subscription"];
/** At most this many per provider: a list, not a pool. */
export const MAX_ORG_FALLBACKS = 10;
/** How long a 429 with no reset the headers name keeps a fallback out. */
export const DEFAULT_FALLBACK_LIMIT_MS = 5 * 60_000;

/** One fallback as stored (`org_model_fallbacks`), the value still sealed. */
export interface OrgFallbackRow {
  id: string;
  provider: OrgKeyProvider;
  kind: OrgFallbackKind;
  label: string;
  sealed: string;
  last4: string;
  position: number;
  addedBy: string | null;
  setAt: string;
  limitedUntil: number | null;
  invalidAt: number | null;
}

/** serving: the one sessions run on now (the first healthy); standby: healthy, below it. */
export type OrgFallbackHealth = "serving" | "standby" | "limited" | "invalid";

/** What the dashboard sees of a fallback: never its value, only the last four characters. */
export interface OrgFallbackView {
  id: string;
  kind: OrgFallbackKind;
  label: string;
  last4: string;
  addedBy?: string;
  setAt: string;
  health: OrgFallbackHealth;
  /** ISO, while `health` is limited. */
  limitedUntil?: string;
}
export type OrgFallbacksView = Record<OrgKeyProvider, OrgFallbackView[]>;

export function isOrgFallbackKind(value: unknown): value is OrgFallbackKind {
  return typeof value === "string" && (ORG_FALLBACK_KINDS as readonly string[]).includes(value);
}

/** Healthy at `now`: not rejected, and not rate-limited past now. */
export function usable(row: Pick<OrgFallbackRow, "limitedUntil" | "invalidAt">, now: number): boolean {
  return row.invalidAt === null && (row.limitedUntil === null || row.limitedUntil <= now);
}

/** The fallback sessions run on: the first healthy one in order, or undefined. `rows` in position order. */
export function serving<R extends Pick<OrgFallbackRow, "limitedUntil" | "invalidAt">>(rows: readonly R[], now: number): R | undefined {
  return rows.find((row) => usable(row, now));
}

/** `rows` (one provider's, in position order) as the dashboard sees them. */
export function fallbackViews(rows: readonly OrgFallbackRow[], now: number): OrgFallbackView[] {
  const first = serving(rows, now);
  return rows.map((row) => {
    const health: OrgFallbackHealth =
      row.invalidAt !== null ? "invalid" : !usable(row, now) ? "limited" : row === first ? "serving" : "standby";
    return {
      id: row.id,
      kind: row.kind,
      label: row.label,
      last4: row.last4,
      ...(row.addedBy ? { addedBy: row.addedBy } : {}),
      setAt: row.setAt,
      health,
      ...(health === "limited" ? { limitedUntil: new Date(row.limitedUntil!).toISOString() } : {}),
    };
  });
}

/**
 * The credential as stored, or the refusal. An Anthropic API key is any `sk-ant-` key but a subscription's
 * `sk-ant-oat` token; a Claude subscription is that token (from `claude setup-token`); an OpenAI key is
 * `sk-…`. A ChatGPT login is never pasted: it comes by a connect code (`OrgFallbacks.addChatgpt`).
 */
export function parseFallback(
  provider: OrgKeyProvider,
  kind: OrgFallbackKind,
  raw: unknown,
): { ok: true; value: string } | { ok: false; refusal: (typeof ORG_MODEL_KEY_ERRORS)[keyof typeof ORG_MODEL_KEY_ERRORS] } {
  if (kind === "subscription") {
    if (provider !== "anthropic") return { ok: false, refusal: ORG_MODEL_KEY_ERRORS.subscriptionProvider };
    const value = parseOrgModelKey(raw, "anthropic");
    return value?.startsWith(SUBSCRIPTION_PREFIX) ? { ok: true, value } : { ok: false, refusal: ORG_MODEL_KEY_ERRORS.subscriptionFormat };
  }
  const value = parseOrgModelKey(raw, provider);
  if (!value || (provider === "anthropic" && value.startsWith(SUBSCRIPTION_PREFIX))) {
    return { ok: false, refusal: provider === "openai" ? ORG_MODEL_KEY_ERRORS.openaiFormat : ORG_MODEL_KEY_ERRORS.format };
  }
  return { ok: true, value };
}

const SUBSCRIPTION_PREFIX = "sk-ant-oat";

/** The kind a stored single key (before work 164) migrates as. */
export function kindOfKey(value: string): OrgFallbackKind {
  return value.startsWith(SUBSCRIPTION_PREFIX) ? "subscription" : "api_key";
}

/** An admin's name for a fallback, trimmed, 1 to 60 printable characters; null when it is not one. */
export function parseLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const label = raw.trim().replace(/\s+/g, " ");
  return /^[^\p{C}]{1,60}$/u.test(label) ? label : null;
}

/** A fallback's name when the admin gives none. */
export function defaultLabel(kind: OrgFallbackKind, position: number): string {
  return `${kind === "subscription" ? "Subscription" : "API key"} ${position}`;
}

/**
 * What an upstream's answer on a fallback means for its health (the proxy's `model-observed`): limited until
 * a time, invalid, a refresh, or nothing. `headers` are the profile's `report` (lower-case names). A 429 on a
 * Claude subscription counts only when Anthropic says the seat's own limit is reached (`unified-status:
 * rejected`), as the overlay judges members' seats; on an API key or a ChatGPT login every 429 is its own. A
 * 401 on a ChatGPT login is an access token to refresh: only a refused refresh makes it invalid.
 */
export function observedFallbackHealth(
  kind: OrgFallbackKind,
  observed: { status?: number; headers?: Record<string, string>; body?: string },
  now: number,
  provider: OrgKeyProvider = "anthropic",
): { status: "limited"; until: number } | { status: "invalid" } | { status: "refresh" } | undefined {
  const chatgpt = provider === "openai" && kind === "subscription";
  if (observed.status === 401) return chatgpt ? { status: "refresh" } : { status: "invalid" };
  if (observed.status !== 429) return undefined;
  const h = observed.headers ?? {};
  if (kind === "subscription" && !chatgpt && h["anthropic-ratelimit-unified-status"]?.trim().toLowerCase() !== "rejected") return undefined;
  const until = limitedUntil(h, now);
  // ChatGPT names no reset in its headers: its body does (`error.resets_at`), often days away for a weekly limit.
  const resets = chatgpt ? chatgptResetsAt(observed.body, now) : undefined;
  return { status: "limited", until: resets !== undefined && resets > until ? resets : until };
}

/** When a ChatGPT usage limit resets, from the 429's body (`error.resets_at` in seconds, or `resets_in_seconds`). */
function chatgptResetsAt(body: string | undefined, now: number): number | undefined {
  let error: unknown;
  try {
    error = (JSON.parse(body ?? "") as { error?: unknown })?.error;
  } catch {
    return undefined; // not JSON, or cut short
  }
  if (!error || typeof error !== "object") return undefined;
  const e = error as { resets_at?: unknown; resets_in_seconds?: unknown };
  const at = Number(e.resets_at);
  if (e.resets_at !== null && e.resets_at !== "" && Number.isFinite(at) && at * 1000 > now) return at * 1000;
  const inS = Number(e.resets_in_seconds);
  if (e.resets_in_seconds !== null && e.resets_in_seconds !== "" && Number.isFinite(inS) && inS > 0) return now + inS * 1000;
  return undefined;
}

/** `retry-after` (seconds or a date), else the latest reset the rate-limit headers name, else a default. */
function limitedUntil(h: Record<string, string>, now: number): number {
  const retry = h["retry-after"]?.trim();
  if (retry) {
    const seconds = Number(retry);
    const at = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(retry);
    if (Number.isFinite(at) && at > now) return at;
  }
  const resets = Object.entries(h)
    .filter(([name]) => /^anthropic-ratelimit-.*reset$/.test(name))
    .map(([, value]) => (/^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value)))
    .filter((at) => Number.isFinite(at) && at > now);
  return resets.length ? Math.max(...resets) : now + DEFAULT_FALLBACK_LIMIT_MS;
}

// ------------------------------------------------------------------ ChatGPT logins (Codex subscription fallbacks)

/** What an organization's ChatGPT fallback seals: both tokens together, so a refresh replaces them in one write. */
export interface ChatgptFallbackTokens {
  accessToken: string;
  refreshToken: string;
  accountId: string;
  /** The access token's expiry, epoch ms. */
  expiresAt: number;
}

/** A ChatGPT account id as the `chatgpt` profile takes it (a header, so nothing else gets in). */
const CHATGPT_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The sealed value of a ChatGPT fallback. */
export function chatgptValue(tokens: ChatgptFallbackTokens): string {
  return JSON.stringify({ a: tokens.accessToken, r: tokens.refreshToken, id: tokens.accountId, exp: tokens.expiresAt });
}

/** The tokens a ChatGPT fallback's value holds, or null when it is not one. */
export function parseChatgptValue(value: string): ChatgptFallbackTokens | null {
  try {
    const v = JSON.parse(value) as Record<string, unknown>;
    if (typeof v.a !== "string" || !v.a || typeof v.r !== "string" || !v.r) return null;
    if (typeof v.id !== "string" || !CHATGPT_ACCOUNT_ID.test(v.id) || typeof v.exp !== "number") return null;
    return { accessToken: v.a, refreshToken: v.r, accountId: v.id, expiresAt: v.exp };
  } catch {
    return null;
  }
}

/** Tokens the overlay hands over are checked as stored: both tokens, a valid account id, a finite expiry. */
export function validChatgptTokens(tokens: ChatgptFallbackTokens): boolean {
  return parseChatgptValue(chatgptValue(tokens)) !== null && Number.isFinite(tokens.expiresAt);
}
