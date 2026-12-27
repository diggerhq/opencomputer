// The scopes of the API (authentication.mdx#scopes), and which of them a key has. The edge
// (cloudflare-workers/api-edge) imports this file, so it imports nothing.

/** The API key scopes. */
export const API_SCOPES = ["sessions:read", "sessions:write", "asks:answer", "secrets:write", "terminals", "work:read", "work:write"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/**
 * Scopes a wildcard never grants: the key must name them (work 095). The Work scopes too (work
 * tracking 3.10): a key made before they existed must not silently read an organization's documents.
 */
const NAMED_ONLY: readonly ApiScope[] = ["secrets:write", "work:read", "work:write"];

/**
 * A key's API scopes. Keys made before scopes existed carry `sandbox:*` (the edge hardcodes it),
 * and `*` or no scopes at all mean the same: every scope except NAMED_ONLY, which a key gets
 * only by naming it (work 095: the one-hour keys sessions mint are `sandbox:*`, and a session must
 * not be able to set a secret). Otherwise the scopes the API knows.
 */
export function apiScopes(raw: readonly string[] | undefined): ApiScope[] {
  const named = (scope: ApiScope) => raw?.includes(scope) ?? false;
  const wildcard = !raw || raw.length === 0 || raw.some((s) => s === "*" || s === "sandbox:*");
  return API_SCOPES.filter((scope) => named(scope) || (wildcard && !NAMED_ONLY.includes(scope)));
}
