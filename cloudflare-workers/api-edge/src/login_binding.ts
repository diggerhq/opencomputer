// Ties a browser sign-in to the browser that started it. Without it, anyone could send someone a
// link to /auth/callback carrying an unspent code of their own, and the person who opened it would
// be signed in as the sender.
//
// /auth/login keeps a random value in a cookie and sends the same value through WorkOS in `state`;
// /auth/callback spends a code only when the two are equal.
//
// A browser keeps one value for all its tabs until one of them is signed in: several tabs send a
// person to sign in at once when a session ends, and a value of each tab's own would fail all but
// the last. The sign-in ends the value, and a tab that comes back later starts again.

// `__Host-`: no other host, a subdomain included, can set it.
const COOKIE = "__Host-oc_login";
/** Long enough to sign up and confirm an email. After it the login restarts, which costs a redirect. */
const TTL_SEC = 60 * 60;
const VALUE = /^[0-9a-f]{64}$/;
const ATTRIBUTES = "HttpOnly; Secure; SameSite=Lax; Path=/";

/** Ends the value, once a login has signed someone in. */
export const END_LOGIN_COOKIE = `${COOKIE}=; ${ATTRIBUTES}; Max-Age=0`;

function held(req: Request): string | null {
  // The name exactly, not trimmed: a subdomain can set a cookie whose name is this one after a space
  // that is not ASCII, which `trim` takes off and `__Host-` does not guard.
  const pairs = req.headers.get("cookie")?.split(";").map((part) => part.replace(/^[ \t]+/, ""));
  const pair = pairs?.find((part) => part.startsWith(`${COOKIE}=`));
  const value = pair?.slice(COOKIE.length + 1);
  return value && VALUE.test(value) ? value : null;
}

/** The value for a login that starts now, and the cookie that keeps it. */
export function startLogin(req: Request): { value: string; cookie: string } {
  const value =
    held(req) ?? [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { value, cookie: `${COOKIE}=${value}; ${ATTRIBUTES}; Max-Age=${TTL_SEC}` };
}

/** Whether the login that came back with `value` in its `state` started in this browser. */
export function startedHere(req: Request, value: string | null): boolean {
  return value !== null && value === held(req);
}
