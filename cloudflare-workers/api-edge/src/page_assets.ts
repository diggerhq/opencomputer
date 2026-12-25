// What the edge adds to the dashboard's files (work 178): hashed files are
// cached for good, and a page says whose it is, so the app can draw what the
// browser holds for that person before any request answers.

import { verifySessionJWT } from "./jwt";
import { isPageNavigation, readCookie } from "./signup_attribution";

/**
 * `<org>.<user>` of the session cookie, readable by the page. It grants
 * nothing: every request is still checked against `oc_session`. The page draws
 * held rows only when they are this person's in this organization.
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

/** Sets `oc_who` on a page to match its session, and clears it when there is none. */
export async function withWhoCookie(req: Request, res: Response, secret: string): Promise<Response> {
  if (!isPageNavigation(req)) return res;
  const cookies = req.headers.get("cookie");
  const session = readCookie(cookies, SESSION_COOKIE);
  const claims = session ? await verifySessionJWT(secret, session) : null;
  const who = claims ? `${claims.org_id}.${claims.user_id}` : null;
  const held = readCookie(cookies, WHO_COOKIE);
  if (who === held) return res;
  const out = new Response(res.body, res);
  out.headers.append("set-cookie", `${WHO_COOKIE}=${who ?? ""}; Secure; SameSite=Lax; Path=/${who ? "" : "; Max-Age=0"}`);
  return out;
}
