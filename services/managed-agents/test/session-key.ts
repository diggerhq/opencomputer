import { env } from "cloudflare:test";
import { SignJWT } from "jose";

/** What api-edge signs for the platform (its session_door.ts). */
export const signed = (claims: Record<string, unknown>) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" }).setIssuer("opencomputer-edge").setAudience("managedagents").setExpirationTime("1h")
    .sign(new TextEncoder().encode((env as unknown as { OC_MANAGED_AGENTS_SECRET: string }).OC_MANAGED_AGENTS_SECRET));
/** `other`: the session `session_key` names, when not the principal's. */
export const keyed = (org: string, session: string | null, other = session) => {
  const oc_principal = { org, subject: session, kind: "agent", via: "agent", session, scopes: ["sessions:read", "sessions:write", "work:read", "work:write"], audiences: [], admin: false, credential: { id: `sk:${org}:${session}:9999999999`, expiresAt: 9999999999 } };
  return signed({ org_id: org, user_id: "computer", principal: "computer", ...(session ? { session_key: other, oc_principal } : {}) });
};
