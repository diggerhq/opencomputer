// The organization's own model API key (bring your own key): an Anthropic API
// key an admin sets in the dashboard, which every session that would run on
// the organization's managed models runs on instead. A member's own Claude or
// ChatGPT seat still comes first (the subscriptions overlay decides that); the
// key replaces only the managed route, and with it the free plan's refusal,
// since the organization pays Anthropic itself.
//
// The key is sealed in the computer's object and leaves it only as a variable
// of a model route (profile `anthropic-key` of the host's model proxy); the
// runner never sees it. The dashboard sees its last four characters.

export const ORG_MODEL_KEY_PROVIDERS = ["anthropic"] as const;
export type OrgModelKeyProvider = (typeof ORG_MODEL_KEY_PROVIDERS)[number];

/** `modelKeys` in GET /v1/computer: which keys are set, never their values. */
export type OrgModelKeyView = { last4: string; setAt: string };
export type OrgModelKeysView = Record<OrgModelKeyProvider, OrgModelKeyView | null>;

export type OrgModelKeyError = { status: number; code: string; message: string };
export type OrgModelKeyResult = { ok: true; modelKeys: OrgModelKeysView; verified: boolean } | ({ ok: false } & OrgModelKeyError);

export const ORG_MODEL_KEY_ERRORS = {
  format: { status: 422, code: "computer_model_key_format", message: "That's not an Anthropic API key. It starts with sk-ant-api." },
  rejected: { status: 422, code: "computer_model_key_rejected", message: "Anthropic did not accept that key." },
  notAdmin: { status: 403, code: "computer_model_key_admin_only", message: "Only an organization admin can change its API keys" },
} as const satisfies Record<string, OrgModelKeyError>;

const ANTHROPIC_KEY = /^sk-ant-api\d\d-[A-Za-z0-9_-]{20,400}$/;
const CHECK_TIMEOUT_MS = 8_000;

/** A pasted key with all whitespace gone; a key has none of its own. */
export function cleanKey(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/\s+/g, "") : "";
}

/** Whether `key` looks like an Anthropic API key (not a setup token, which is a seat). */
export function isAnthropicApiKey(key: string): boolean {
  return ANTHROPIC_KEY.test(key);
}

/**
 * Asks Anthropic whether it takes `key` (GET /v1/models, which spends
 * nothing): "rejected" on 401 or 403, "ok" on 2xx, "unchecked" when Anthropic
 * could not say (down, slow, rate limited), and then the key is saved anyway.
 */
export async function checkAnthropicKey(key: string, fetcher: typeof fetch = fetch): Promise<"ok" | "rejected" | "unchecked"> {
  try {
    const response = await fetcher("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) return "rejected";
    return response.ok ? "ok" : "unchecked";
  } catch {
    return "unchecked";
  }
}

/** The AAD of an organization's sealed key for `provider`. */
export function orgModelKeyContext(accountId: string, provider: OrgModelKeyProvider): string {
  return `${accountId}\0byok\0${provider}`;
}
