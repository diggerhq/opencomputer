// Who is asking (tracks and threads spec 34.3). The edge verifies the
// credential and resolves it to a Principal, which rides the assertion as the
// `oc_principal` claim; state and link actors never see a credential.
//
// The type, the scopes and the ids are managed agents', which reads what this
// makes: they are imported from its source, never copied.

import { COMPUTER_PRINCIPAL, type Principal } from "../../../services/managed-agents/src/auth/principal.js";
import { API_SCOPES, type ApiScope, apiScopes } from "../../../services/managed-agents/src/auth/scopes.js";
import { isSessionId, memberId } from "../../../services/managed-agents/src/ids/session-ids.js";

export { COMPUTER_PRINCIPAL, isSessionId, memberId, type Principal };

/** What a member by the Mac app's token may do: what the surface uses, its secret form included (no terminals). */
export const MEMBER_SCOPES: readonly ApiScope[] = [
  "sessions:read",
  "sessions:write",
  "asks:answer",
  "secrets:write",
  "work:read",
  "work:write",
];

/** A member by cookie: the web tab is not narrowed (it sets organization secrets). */
export const DASHBOARD_SCOPES: readonly ApiScope[] = API_SCOPES;

/** A member by cookie (`dashboard`) or by the Mac app's token (`app`). */
export async function memberPrincipal(input: {
  org: string;
  userId: string;
  admin: boolean;
  via: "dashboard" | "app";
  credential: { id: string; expiresAt: number | null };
}): Promise<Principal> {
  const subject = await memberId(input.userId);
  return {
    org: input.org,
    subject,
    kind: "member",
    via: input.via,
    scopes: [...(input.via === "dashboard" ? DASHBOARD_SCOPES : MEMBER_SCOPES)],
    audiences: ["org", `member:${subject}`],
    admin: input.admin,
    credential: input.credential,
  };
}

/**
 * An API key. A key whose record names a session (`session_key`, migration
 * 0010, always a `cs_…` id) is that session's agent: `work:read` and
 * `work:write` are added and `terminals` taken away; its reach is checked by
 * SessionLog and Org, not here. A computer's key without one has no
 * principal (null): it is refused, never read as an organization-wide key.
 * Any other key is its creator's, `opc` or `api` by the caller's user agent
 * (as the edge's telemetry tells them apart).
 */
export async function keyPrincipal(input: {
  org: string;
  createdBy: string | null;
  admin: boolean;
  keyId: string;
  scopes: readonly string[];
  /** Epoch ms, or null for a key that never expires. */
  expiresAt: number | null;
  sessionKey?: string | null;
  userAgent?: string | null;
}): Promise<Principal | null> {
  const credential = { id: input.keyId, expiresAt: input.expiresAt };
  if (input.sessionKey || input.createdBy === COMPUTER_PRINCIPAL) {
    if (!isSessionId(input.sessionKey)) return null;
    const scopes = new Set<ApiScope>(apiScopes(input.scopes));
    scopes.add("work:read");
    scopes.add("work:write");
    scopes.delete("terminals");
    return {
      org: input.org,
      subject: input.sessionKey,
      kind: "agent",
      via: "agent",
      scopes: API_SCOPES.filter((scope) => scopes.has(scope)),
      audiences: [],
      session: input.sessionKey,
      admin: false,
      credential,
    };
  }
  const subject = await memberId(input.createdBy ?? "");
  return {
    org: input.org,
    subject,
    kind: "key",
    via: (input.userAgent ?? "").startsWith("opc/") ? "opc" : "api",
    scopes: apiScopes(input.scopes),
    audiences: ["org", `member:${subject}`],
    admin: input.admin,
    credential,
  };
}

/**
 * The credential id of a session cookie: `ck:<org>:<user>:<exp>:<hash>`, so
 * Live can revalidate it by id alone (the membership still exists, the
 * cookie not expired) and a sign-out can name the one cookie it ends.
 */
export async function cookieCredentialId(
  token: string,
  org: string,
  userId: string,
  expSec: number,
): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );
  const hash = [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `ck:${org}:${userId}:${expSec}:${hash}`;
}

export function parseCookieCredentialId(
  id: string,
): { org: string; userId: string; expSec: number } | null {
  const parts = id.split(":");
  if (parts.length !== 5 || parts[0] !== "ck") return null;
  const expSec = Number(parts[3]);
  if (!parts[1] || !parts[2] || !Number.isFinite(expSec)) return null;
  return { org: parts[1], userId: parts[2], expSec };
}

/**
 * `x-oc-principal: <org>/<subject>` (spec 34.2): absent is fine; present, it
 * must name the credential's principal.
 */
export function principalHeaderMatches(request: Request, principal: Principal): boolean {
  const named = request.headers.get("x-oc-principal");
  if (named === null) return true;
  return named === `${principal.org}/${principal.subject}`;
}
