// What the edge adds to the dashboard's files (work 178): hashed files are
// cached for good, and a page says whose it is, so the app can draw what the
// browser holds for that person before any request answers.

import { decodeJwt } from "jose";
import { type SessionClaims, verifySessionJWT } from "./jwt";
import { isPageNavigation, readCookie } from "./signup_attribution";

/**
 * `<org>.<user>` of the session cookie, readable by the page. It grants
 * nothing: every request is still checked against `oc_session`. The page draws
 * held rows only when they are this person's in this organization. A page may
 * be opened from the device (web/src/from-device), with no request here, so
 * the cookie changes with every session cookie, not only with a page, and
 * ends when the session does.
 */
export const WHO_COOKIE = "oc_who";
const SESSION_COOKIE = "oc_session";

const IMMUTABLE = "public, max-age=31536000, immutable";

/** A file under /assets/ (its name carries its hash), or whatever else the binding answers. */
export async function fetchAsset(req: Request, assets: Fetcher): Promise<Response> {
  if (!new URL(req.url).pathname.startsWith("/assets/")) return assets.fetch(req);
  // Asked for whole: a 304 cannot say whether the held copy is the file or the
  // page a missing file is answered with, and only the file may be kept.
  const headers = new Headers(req.headers);
  headers.delete("if-none-match");
  headers.delete("if-modified-since");
  const res = await assets.fetch(new Request(req, { headers }));
  if (res.status !== 200 || (res.headers.get("content-type") ?? "text/html").includes("text/html")) return res;
  const out = new Response(res.body, res);
  out.headers.set("cache-control", IMMUTABLE);
  return out;
}

const WHO_ATTRIBUTES = "Secure; SameSite=Lax; Path=/";
const whoCookie = (claims: Pick<SessionClaims, "org_id" | "user_id" | "exp"> | null) =>
  claims
    ? `${WHO_COOKIE}=${claims.org_id}.${claims.user_id}; ${WHO_ATTRIBUTES}; Max-Age=${Math.max(0, claims.exp - Math.floor(Date.now() / 1000))}`
    : `${WHO_COOKIE}=; ${WHO_ATTRIBUTES}; Max-Age=0`;

/** Each `set-cookie` on its own. The runtime has it; the types this project loads are of an older one. */
export const setCookies = (headers: Headers) => (headers as Headers & { getSetCookie(): string[] }).getSetCookie();

/** Beside any `oc_session` a response sets or clears, the `oc_who` that says the same. Every response passes here. */
export function withWhoOfSession(res: Response): Response {
  const set = setCookies(res.headers).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (set === undefined) return res;
  // Minted by this edge a moment ago: read, not verified.
  const token = set.slice(SESSION_COOKIE.length + 1).split(";")[0];
  const out = new Response(res.body, res);
  out.headers.append("set-cookie", whoCookie(token ? decodeJwt<SessionClaims>(token) : null));
  return out;
}

/** Sets `oc_who` on a page to match its session, and clears it when there is none. */
export async function withWhoCookie(req: Request, res: Response, secret: string): Promise<Response> {
  if (!isPageNavigation(req)) return res;
  const cookies = req.headers.get("cookie");
  const session = readCookie(cookies, SESSION_COOKIE);
  const claims = session ? await verifySessionJWT(secret, session) : null;
  // Set again when it already matches: its end moves with the session's.
  if (!claims && readCookie(cookies, WHO_COOKIE) === null) return res;
  const out = new Response(res.body, res);
  out.headers.append("set-cookie", whoCookie(claims));
  return out;
}
