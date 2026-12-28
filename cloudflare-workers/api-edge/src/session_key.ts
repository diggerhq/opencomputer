// The one-hour key of a computer session (serverless-agents-ws work 067, 080):
// `osb_s1_<hex of org.session.exp>_<HMAC-SHA256 hex>`. The edge signs it and the
// edge checks it, so neither making nor using one reads or writes D1: a message
// that opens a turn waits for this key when the session holds none (work 211, S5).
//
// Invariants: signed with SESSION_JWT_SECRET, whose holder can sign in as anyone
// already, over a labelled string no JWT can equal; it names one organization and one `cs_…`
// session; nothing is stored, so one key cannot be revoked: it ends by its hour,
// and all of them by a new secret.

import { COMPUTER_SESSION_KEY_SCOPES, hashAPIKey } from "./api_keys";
import { isSessionId } from "./principal";

const PREFIX = "osb_s1_";
export const SESSION_KEY_TTL_SEC = 3600;
const SHAPE = /^osb_s1_((?:[0-9a-f]{2})+)_([0-9a-f]{64})$/;

export interface SessionKey {
  orgID: string;
  sessionKey: string;
  /** Epoch seconds. */
  expiresAt: number;
  /** Names the key where a stored key's row id would: in assertions, and when Live asks whether it still holds. */
  id: string;
  hash: string;
  scopes: readonly string[];
}

const encoder = new TextEncoder();
const toHex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const signed = (claims: string) => encoder.encode(`session-key.v1.${claims}`);
const hmacKey = (secret: string, use: "sign" | "verify") =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]);

export const isSignedSessionKey = (key: string): boolean => key.startsWith(PREFIX);

export async function mintSessionKey(
  secret: string,
  orgID: string,
  sessionKey: string,
): Promise<{ key: string; expiresAt: string }> {
  if (!secret) throw new Error("session keys need SESSION_JWT_SECRET");
  const exp = Math.floor(Date.now() / 1000) + SESSION_KEY_TTL_SEC;
  const claims = toHex(encoder.encode(`${orgID}.${sessionKey}.${exp}`));
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), signed(claims)));
  return { key: `${PREFIX}${claims}_${toHex(signature)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/** The key's claims; null when it is malformed, not ours or past its hour. */
export async function verifySessionKey(secret: string, key: string): Promise<SessionKey | null> {
  const [, claims, signature] = SHAPE.exec(key) ?? [];
  if (!secret || !claims || !signature) return null;
  if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), fromHex(signature), signed(claims)))) return null;
  const [, orgID, sessionKey, exp] = /^(.+)\.([^.]+)\.(\d+)$/.exec(new TextDecoder().decode(fromHex(claims))) ?? [];
  if (!orgID || !isSessionId(sessionKey)) return null;
  const expiresAt = Number(exp);
  if (expiresAt <= Math.floor(Date.now() / 1000)) return null;
  return {
    orgID,
    sessionKey,
    expiresAt,
    id: `sk:${orgID}:${sessionKey}:${expiresAt}`,
    hash: await hashAPIKey(key),
    scopes: COMPUTER_SESSION_KEY_SCOPES,
  };
}

/** The expiry (epoch seconds) in a session key's id; null when the id is another credential's. */
export function sessionKeyIdExpiry(id: string): number | null {
  const exp = /^sk:.+:cs_[0-9a-z]+:(\d+)$/.exec(id)?.[1];
  return exp ? Number(exp) : null;
}
