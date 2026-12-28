// A file's address and the token to read it with, closed to everyone but the edge (029 S5, shape `sealed`). Throwaway.
//
// The Slack actor seals; the machine carries the result and cannot read it; a stateless route at the edge opens it.
// AES-256-GCM: what is inside is hidden, and a changed byte, another session or another label fails to open.
// Invariants: the session is the authenticated data, so a seal opens only for the session it was made for, which the
// route takes from the caller's own checked key, never from the request; the host is checked at both ends; a redirect
// is an answer, never followed; the machine gets the bytes and three headers, and nothing else Slack said.

const enc = new TextEncoder();
const b64 = (u8) => btoa(String.fromCharCode(...u8)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unb64 = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

/** One key for this use only, made from the edge's secret; kept, as neither changes while the Worker runs. */
const keys = new Map();
function keyOf(secret) {
  let k = keys.get(secret);
  if (!k) {
    k = crypto.subtle
      .importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"])
      .then((raw) => crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode("file-seal.v1") }, raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));
    keys.set(secret, k);
  }
  return k;
}
const bound = (session) => enc.encode(`file-seal.v1.${session}`);

/** `file`: { url, token, exp (epoch ms), maxBytes }. */
export async function seal(secret, session, file, allowed) {
  if (!allowed(file.url)) throw new Error("not a file host");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bound(session) }, await keyOf(secret), enc.encode(JSON.stringify(file))));
  const out = new Uint8Array(12 + sealed.length);
  out.set(iv);
  out.set(sealed, 12);
  return `fs1_${b64(out)}`;
}

/** What is in it; null when it is not ours, changed, for another session, or past its time. */
export async function open(secret, session, text, now = Date.now()) {
  if (!/^fs1_[\w-]{40,8000}$/.test(text ?? "")) return null;
  try {
    const all = unb64(text.slice(4));
    const file = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.subarray(0, 12), additionalData: bound(session) }, await keyOf(secret), all.subarray(12))));
    return file.exp > now ? file : null;
  } catch {
    return null;
  }
}

/** Where the bot token may go: as `slackHosted` in computer/src/runner/attachments.ts. */
export function slackHosted(url) {
  const u = URL.canParse(url) ? new URL(url) : undefined;
  return u?.protocol === "https:" && !u.port && !u.username && /(^|\.)(slack\.com|slack-gov\.com|slack-files\.com)$/.test(u.hostname);
}

const no = (status, code) => Response.json({ error: { code } }, { status, headers: { "cache-control": "no-store" } });

/** The route: opens the seal and passes the file's bytes on as they come. `send` is `fetch`, or a test's. */
export async function pass({ secret, session, text, allowed = slackHosted, headers, send = fetch }) {
  const file = await open(secret, session, text);
  if (!file) return no(403, "file_seal_invalid");
  if (!allowed(file.url)) return no(403, "file_host_refused");
  const r = await send(file.url, { redirect: "manual", headers: headers ? headers(file) : { authorization: `Bearer ${file.token}` } });
  if (r.status !== 200 && r.status !== 206) {
    await r.body?.cancel();
    return no(502, `file_source_${r.status}`);
  }
  if (Number(r.headers.get("content-length") ?? 0) > file.maxBytes) {
    await r.body?.cancel();
    return no(413, "file_too_large");
  }
  const out = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  for (const h of ["content-type", "content-length"]) if (r.headers.has(h)) out.set(h, r.headers.get(h));
  return new Response(r.body, { headers: out });
}
