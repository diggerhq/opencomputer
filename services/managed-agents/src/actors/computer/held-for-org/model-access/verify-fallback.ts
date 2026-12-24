// Asking the provider whether an organization's fallback credential works
// (work 164 follow-up). Used twice: when an admin adds an API key (a key the
// provider rejects is refused there, not stored to fail the next turn), and
// when the proxy reports a 401 on a fallback (a fallback is marked invalid for
// good only when the provider also rejects it on a request of our own, so one
// 401 that was not the key's does not take a working key out).
//
// The check is a cheap authenticated GET that spends nothing: `GET /v1/models`
// on Anthropic (x-api-key) and on OpenAI (Bearer). A Claude subscription's
// token is not checked: Anthropic serves it only to Claude Code's own
// requests, so a 401 from the proxy is already the token's. Anything other
// than a 401 or 403 is not a verdict ("unknown"), so an outage or a timeout
// never refuses a key or keeps a rejected one in.

import type { OrgFallbackKind, OrgKeyProvider } from "./org-model-key.js";

export type FallbackVerdict = "ok" | "rejected" | "unknown";

const TIMEOUT_MS = 8_000;

export async function verifyFallback(
  provider: OrgKeyProvider,
  kind: OrgFallbackKind,
  value: string,
  fetcher: typeof fetch = fetch,
): Promise<FallbackVerdict> {
  if (kind === "subscription") return "unknown";
  const request =
    provider === "anthropic"
      ? new Request("https://api.anthropic.com/v1/models?limit=1", { headers: { "x-api-key": value, "anthropic-version": "2023-06-01" } })
      : new Request("https://api.openai.com/v1/models", { headers: { authorization: `Bearer ${value}` } });
  try {
    const response = await fetcher(request, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return "ok";
    if (response.status === 401 || response.status === 403) return "rejected";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * The upstream's error type from the start of a 4xx body (`{"error":{"type":"authentication_error",…}}` on
 * Anthropic, `{"error":{"code":"invalid_api_key",…}}` on OpenAI), for the log: a short identifier only,
 * never the body's message.
 */
export function upstreamErrorType(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const error = (JSON.parse(body) as { error?: { type?: unknown; code?: unknown } }).error;
    const type = typeof error?.type === "string" ? error.type : typeof error?.code === "string" ? error.code : undefined;
    return type && /^[a-z0-9_.-]{1,64}$/i.test(type) ? type : undefined;
  } catch {
    return undefined;
  }
}
