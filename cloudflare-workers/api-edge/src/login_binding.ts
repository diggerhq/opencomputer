// Ties a browser sign-in to the browser that started it. Without it, anyone could send someone a
// link to /auth/callback carrying an unspent code of their own, and the person who opened it would
// be signed in as the sender.
//
// /auth/login keeps a random value in a cookie and sends the same value through WorkOS in `state`;
// /auth/callback spends a code only when the two are equal.
//
// A browser keeps one value for all its tabs while it lasts: several tabs send a person to sign in
// at once when a session ends, and a value of each tab's own would fail all but the last.

import { readCookie } from "./signup_attribution";

// `__Host-`: no other host, a subdomain included, can set it.
const COOKIE = "__Host-oc_login";
/** Long enough to sign up and confirm an email. After it the login restarts, which costs a redirect. */
const TTL_SEC = 60 * 60;
const VALUE = /^[0-9a-f]{64}$/;

function held(req: Request): string | null {
  const value = readCookie(req.headers.get("cookie"), COOKIE);
  return value && VALUE.test(value) ? value : null;
}

/** The value for a login that starts now, and the cookie that keeps it. */
export function startLogin(req: Request): { value: string; cookie: string } {
  const value =
    held(req) ?? [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { value, cookie: `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${TTL_SEC}` };
}

/** Whether the login that came back with `value` in its `state` started in this browser. */
export function startedHere(req: Request, value: string | null): boolean {
  return value !== null && value === held(req);
}
