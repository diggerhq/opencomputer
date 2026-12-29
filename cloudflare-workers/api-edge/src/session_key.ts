// The one-hour key of a computer session (serverless-agents-ws work 067, 080):
// `osb_s1_<JWT>`. The edge signs it and the edge checks it, so neither making
// nor using one reads or writes D1: a message that opens a turn waits for this
// key when the session holds none (work 211, S5). The `osb_` in front is what
// sends it down the key path at every door, as any other key.
//
// Invariants: the JWT is the edge's kind (jwt.ts: HS256, SESSION_JWT_SECRET,
// whose holder can sign in as anyone already) under its own issuer, so no
// cookie or app token is a session's key and no session's key is either of
// them; it names one organization and one `cs_…` session, and says whether that
// is a person's thread (`person`), which is the word of the Computer that asked
// for it and never of the machine it is for; nothing is stored,
// so one key cannot be revoked: it ends by its hour, and all of them by a new
// secret.

import { COMPUTER_SESSION_KEY_SCOPES, hashAPIKey } from "./api_keys";
import { signJWT, verifyJWT } from "./jwt";
import { isSessionId } from "./principal";

const PREFIX = "osb_s1_";
const ISSUER = "opencomputer-session-key";
const SESSION_KEY_TTL_SEC = 3600;

interface Claims {
  /** The `cs_…` session. */
  sub: string;
  org_id: string;
  /** The session is a person's thread, for good. Absent: not said, so whoever serves the key asks. */
  person?: true;
  iat: number;
  exp: number;
}

export interface SessionKey {
  orgID: string;
  sessionKey: string;
  /** The key says its session is a person's thread. */
  person: boolean;
  /** Epoch seconds. */
  createdAt: number;
  expiresAt: number;
  /** Names the key where a stored key's row id would: in assertions, and when Live asks whether it still holds. */
  id: string;
  hash: string;
  scopes: readonly string[];
}

export const isSignedSessionKey = (key: string): boolean => key.startsWith(PREFIX);

export async function mintSessionKey(
  secret: string,
  orgID: string,
  sessionKey: string,
  person = false,
): Promise<{ key: string; expiresAt: string }> {
  if (!secret) throw new Error("session keys need SESSION_JWT_SECRET");
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + SESSION_KEY_TTL_SEC;
  const claims: Claims = { sub: sessionKey, org_id: orgID, ...(person ? { person: true } : {}), iat, exp };
  return { key: PREFIX + (await signJWT(secret, { iss: ISSUER, ...claims })), expiresAt: new Date(exp * 1000).toISOString() };
}

/** The key's claims; null when it is malformed, not ours or past its hour. */
export async function verifySessionKey(secret: string, key: string): Promise<SessionKey | null> {
  if (!isSignedSessionKey(key)) return null;
  const claims = await verifyJWT<Partial<Claims>>(secret, key.slice(PREFIX.length), ISSUER);
  if (!claims) return null;
  const { sub, org_id: orgID, iat, exp } = claims;
  // jose refuses a passed `exp` but not a missing one: a key that names no end is not one of ours.
  // Nor is one that lasts longer than the hour we give it.
  if (!isSessionId(sub) || typeof orgID !== "string" || !orgID || !Number.isInteger(iat) || !Number.isInteger(exp)) return null;
  if (exp! - iat! > SESSION_KEY_TTL_SEC) return null;
  return {
    orgID,
    sessionKey: sub,
    person: claims.person === true,
    createdAt: iat!,
    expiresAt: exp!,
    id: `sk:${orgID}:${sub}:${exp}`,
    hash: await hashAPIKey(key),
    scopes: COMPUTER_SESSION_KEY_SCOPES,
  };
}

/** The expiry (epoch seconds) in a session key's id; null when the id is another credential's. */
export function sessionKeyIdExpiry(id: string): number | null {
  const exp = /^sk:.+:cs_[0-9a-z]+:(\d+)$/.exec(id)?.[1];
  return exp ? Number(exp) : null;
}
