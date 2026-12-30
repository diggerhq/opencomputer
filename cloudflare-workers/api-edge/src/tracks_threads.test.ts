// Tracks and threads at the edge (spec 34.3, 37, 38, 18.7): the principal in
// the assertion, the allowlist, principal_mismatch, the /live upgrade, Live's
// credential check and the Mac app's sign-in, against the real D1 schema.
import { afterEach, describe, expect, it, vi } from "vitest";
import { base64url, SignJWT } from "jose";

import worker, { type Env, LiveCredentials } from "./index";
import { hashAPIKey } from "./api_keys";
import { keyPrincipal, memberId } from "./principal";
import { mintSessionKey } from "./session_key";
import { mintSessionJWT, signJWT, verifySessionJWT } from "./jwt";
import { mintAppToken, verifyAppToken } from "./app_auth";
import { d1Of, schemaDB, type DatabaseSync } from "./test_sqlite_d1";

const ORIGIN = "https://app.opencomputer.dev";
const BLUE = "https://managedagents.test";
const ORG = "org_tt";
const USER = "user_01J0000000000000000000000A";
const SUBJECT = "usr_01j0000000000000000000000a";
const SESSION = "cs_0123456789abcdef";

function seeded(): { db: DatabaseSync; env: Env } {
  const db = schemaDB();
  const now = 1_790_000_000;
  db.prepare(
    "INSERT INTO orgs (id, name, slug, plan, home_cell, created_at, updated_at) VALUES (?, 'Acme', 'acme', 'pro', 'c', ?, ?)",
  ).run(ORG, now, now);
  db.prepare("INSERT INTO users (id, email, name, created_at) VALUES (?, 'igor@example.com', 'Igor', ?)").run(USER, now);
  db.prepare("INSERT INTO org_memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(ORG, USER, now);
  const env = {
    OPENCOMPUTER_DB: d1Of(db),
    SESSION_JWT_SECRET: "test-session-secret",
    WORKER_ENV: "test",
    CF_ADMIN_SECRET: "",
    MANAGED_AGENTS_API_URL: BLUE,
    OC_MANAGED_AGENTS_SECRET: "assert-secret",
    COMPUTER_ENABLED_FOR_ALL: "true",
  } as unknown as Env;
  return { db, env };
}

let keySeq = 0;
async function addKey(
  db: DatabaseSync,
  o: { createdBy?: string; scopes?: string; sessionKey?: string | null; expiresAt?: number | null } = {},
): Promise<{ key: string; id: string }> {
  keySeq += 1;
  const key = `osb_tt_${keySeq}_${crypto.randomUUID().replace(/-/g, "")}`;
  const id = `key-tt-${keySeq}-${crypto.randomUUID()}`;
  db.prepare(
    `INSERT INTO api_keys (id, org_id, created_by, key_hash, key_prefix, name, scopes, created_at, expires_at, session_key)
     VALUES (?, ?, ?, ?, 'osb_tt', 'laptop', ?, 1790000000, ?, ?)`,
  ).run(id, ORG, o.createdBy ?? USER, await hashAPIKey(key), o.scopes ?? "sessions:read,sessions:write,asks:answer,terminals", o.expiresAt ?? null, o.sessionKey ?? null);
  return { key, id };
}

function b64url(bytes: Uint8Array | ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sessionCookie(): Promise<string> {
  const enc = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const input =
    b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" }))) +
    "." +
    b64url(enc.encode(JSON.stringify({ iss: "opensandbox-session", sub: USER, iat: now, exp: now + 3600, org_id: ORG, user_id: USER, plan: "pro" })));
  const key = await crypto.subtle.importKey("raw", enc.encode("test-session-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `oc_session=${input}.${b64url(await crypto.subtle.sign("HMAC", key, enc.encode(input)))}`;
}

function claims(token: string): Record<string, unknown> {
  return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
}

function ctx(): ExecutionContext {
  return { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;
}

function api(path: string, init?: RequestInit): Request {
  return new Request(`${ORIGIN}/api/managed-agents/computer${path}`, init);
}

function assertedPrincipal(fetchMock: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  const [, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return claims(new Headers(init.headers).get("x-opencomputer-agent-token") ?? "").oc_principal as Record<string, unknown>;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the principal in the assertion", () => {
  it("maps a member id as managed agents does", async () => {
    expect(await memberId(USER)).toBe(SUBJECT);
    expect(await memberId("11111111-1111-4111-8111-111111111111")).toMatch(/^usr_x[0-9a-f]{26}$/);
  });

  it("names a key by its creator, opc or api by the user agent; the principal is the only caller claim", async () => {
    const { db, env } = seeded();
    const { key, id } = await addKey(db, { expiresAt: 1_900_000_000 });
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    await worker.fetch(api("/sessions", { headers: { "x-api-key": key, "user-agent": "opc/1.0" } }), env, ctx());
    await worker.fetch(api("/sessions", { headers: { "x-api-key": key } }), env, ctx());
    expect(assertedPrincipal(fetchMock, 0)).toEqual({
      org: ORG,
      subject: SUBJECT,
      kind: "key",
      via: "opc",
      scopes: ["sessions:read", "sessions:write", "asks:answer", "terminals"],
      audiences: ["org", `member:${SUBJECT}`],
      admin: true,
      credential: { id, expiresAt: 1_900_000_000_000 },
    });
    expect(assertedPrincipal(fetchMock, 1).via).toBe("api");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(claims(new Headers(init.headers).get("x-opencomputer-agent-token")!)).toMatchObject({ key_id: id, user_id: USER });
    expect(claims(new Headers(init.headers).get("x-opencomputer-agent-token")!).role).toBeUndefined();
  });

  it("names the member of no id for a key that records no creator, which managed agents refuses where an owner is asked for", async () => {
    const key = { org: ORG, admin: false, keyId: "key-1", scopes: ["sessions:write"], expiresAt: null };
    expect((await keyPrincipal({ ...key, createdBy: null }))!.subject).toBe(await memberId(""));
    expect((await keyPrincipal({ ...key, createdBy: USER }))!.subject).toBe(SUBJECT);
  });

  it.each([
    ["for a session", SESSION],
    ["with no session", null],
  ])("refuses a stored computer key %s: a session's key is signed, never a row", async (_, sessionKey) => {
    const { db, env } = seeded();
    const { key, id } = await addKey(db, { createdBy: "computer", sessionKey, expiresAt: 1_900_000_000 });
    const fetchMock = vi.fn().mockResolvedValue(Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    const res = await worker.fetch(api("/sessions", { headers: { authorization: `Bearer ${key}` } }), env, ctx());
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await new LiveCredentials(ctx(), env).principal(key)).toBeNull();
    expect(await new LiveCredentials(ctx(), env).revoked([id])).toEqual([id]);
  });
});

describe("a session's signed key", () => {
  const SECRET = "test-session-secret";
  const noDB = (env: Env) => ({ ...env, OPENCOMPUTER_DB: { prepare: (sql: string) => { throw new Error(`asked the database: ${sql}`); } } }) as unknown as Env;
  const call = async (key: string, env: Env) => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    const res = await worker.fetch(api("/work/overview", { headers: { authorization: `Bearer ${key}` } }), env, ctx());
    return { status: res.status, fetchMock };
  };

  it("is that session's agent, and no database is asked about it", async () => {
    const env = noDB(seeded().env);
    const { key, expiresAt } = await mintSessionKey(SECRET, ORG, SESSION);
    const { status, fetchMock } = await call(key, env);
    expect(status).toBe(200);
    const expected = {
      org: ORG,
      subject: SESSION,
      kind: "agent",
      via: "agent",
      scopes: ["sessions:read", "sessions:write", "asks:answer", "work:read", "work:write"],
      audiences: [],
      session: SESSION,
      admin: false,
      credential: { id: `sk:${ORG}:${SESSION}:${Date.parse(expiresAt) / 1000}`, expiresAt: Date.parse(expiresAt) },
    };
    expect(assertedPrincipal(fetchMock)).toEqual(expected);
    expect(await new LiveCredentials(ctx(), env).principal(key)).toMatchObject({ subject: SESSION, kind: "agent" });
  });

  it("says it is a person's thread only when signed so, and no change to it does", async () => {
    const env = noDB(seeded().env);
    const asserted = async (key: string) => {
      const { status, fetchMock } = await call(key, env);
      if (status !== 200) return status;
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      return claims(new Headers(init.headers).get("x-opencomputer-agent-token")!).session_person ?? null;
    };
    const { key: bots } = await mintSessionKey(SECRET, ORG, SESSION);
    const { key: persons } = await mintSessionKey(SECRET, ORG, SESSION, true);
    expect(await asserted(persons)).toBe(true);
    expect(await asserted(bots)).toBeNull();
    // The word added to a key without it, and one key's body under the other's signature.
    const [header, payload, signature] = bots.slice("osb_s1_".length).split(".");
    const said = JSON.parse(new TextDecoder().decode(base64url.decode(payload)));
    expect(await asserted(`osb_s1_${header}.${base64url.encode(JSON.stringify({ ...said, person: true }))}.${signature}`)).toBe(401);
    expect(await asserted(`osb_s1_${header}.${persons.split(".")[1]}.${signature}`)).toBe(401);
  });

  it("is refused when changed, signed by another secret, of another kind or past its hour", async () => {
    const { env } = seeded();
    const { key } = await mintSessionKey(SECRET, ORG, SESSION);
    const [header, payload, signature] = key.slice("osb_s1_".length).split(".");
    const b64 = (value: unknown) => base64url.encode(JSON.stringify(value));
    const claims = JSON.parse(new TextDecoder().decode(base64url.decode(payload)));
    const ours = (changed: Record<string, unknown>) => signJWT(SECRET, { ...claims, ...changed }).then((jwt) => `osb_s1_${jwt}`);
    const forged = [
      `osb_s1_${header}.${b64({ ...claims, org_id: "org_other" })}.${signature}`,
      `osb_s1_${header}.${payload}.${"A".repeat(signature.length)}`,
      `osb_s1_${header}.${payload}.`,
      `osb_s1_${header}.${payload}`,
      `osb_s1_${b64({ alg: "none", typ: "JWT" })}.${payload}.`,
      "osb_s1_",
      (await mintSessionKey("another-secret", ORG, SESSION)).key,
      // Signed with the right secret, but not a session's key: a cookie, an app token, and claims we never sign.
      `osb_s1_${await mintSessionJWT(SECRET, ORG, "user_1", "pro")}`,
      await ours({ iss: "opensandbox-app" }),
      await ours({ exp: undefined }),
      await ours({ exp: claims.iat + 3601 }),
      await ours({ iat: undefined }),
      `osb_s1_${await new SignJWT(claims).setProtectedHeader({ alg: "HS512", typ: "JWT" }).sign(new TextEncoder().encode(SECRET))}`,
      `osb_s1_${await mintAppToken(SECRET, ORG, "user_1", "dev_1")}`,
      await ours({ sub: "usr_1" }),
      await ours({ sub: undefined }),
      await ours({ org_id: "" }),
      await ours({ org_id: 7 }),
    ];
    for (const bad of forged) expect((await call(bad, env)).status, bad).toBe(401);
    // Nor is a session's key a cookie or an app token when its prefix is taken off.
    expect(await verifySessionJWT(SECRET, key.slice("osb_s1_".length))).toBeNull();
    expect(await verifyAppToken(SECRET, key.slice("osb_s1_".length))).toBeNull();
    expect((await call(key.slice("osb_s1_".length), env)).status).toBe(401);
    expect((await call(key, env)).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_601_000 });
    expect((await call(key, env)).status).toBe(401);
    expect(await new LiveCredentials(ctx(), env).principal(key)).toBeNull();
  });

  it("holds for Live until its hour", async () => {
    const env = noDB(seeded().env);
    const now = Math.floor(Date.now() / 1000);
    const live = `sk:${ORG}:${SESSION}:${now + 60}`;
    const ended = `sk:${ORG}:${SESSION}:${now - 60}`;
    expect(await new LiveCredentials(ctx(), env).revoked([live, ended])).toEqual([ended]);
  });

  it("is not called revoked when it cannot be", async () => {
    const { env } = seeded();
    const { key } = await mintSessionKey(SECRET, ORG, SESSION);
    const res = await worker.fetch(new Request(`${ORIGIN}/auth/cli/credential`, { method: "DELETE", headers: { "x-api-key": key } }), env, ctx());
    expect(res.status).toBe(403);
    expect((await call(key, env)).status).toBe(200);
  });
});

describe("scopes of tracks and threads", () => {

  // Managed-agents' route table holds each route's scope and refuses there; the edge asserts the credential's scopes.
  it("leaves a route's scope to managed-agents and asserts the credential's", async () => {
    const { db, env } = seeded();
    const { key } = await addKey(db, { scopes: "sessions:read" });
    const fetchMock = vi.fn().mockResolvedValue(Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    const res = await worker.fetch(api("/work/overview", { headers: { "x-api-key": key } }), env, ctx());
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(assertedPrincipal(fetchMock)).toMatchObject({ scopes: ["sessions:read"] });
  });
});

function settlingCtx(): { ctx: ExecutionContext; settle: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  return { ctx, settle: async () => void (await Promise.allSettled(pending)) };
}

/** What Live answers an upgrade (Node's Response cannot carry a 101). */
function upgraded(): Response {
  return { status: 101, ok: false, headers: new Headers({ "sec-websocket-protocol": "oc.live.v1" }), webSocket: {} } as unknown as Response;
}

function liveRequest(headers: Record<string, string>): Request {
  return api("/live", { headers: { upgrade: "websocket", ...headers } });
}

describe("GET /live", () => {

  it("refuses a cookie without the exact Origin", async () => {
    const { env } = seeded();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const origin of [null, "https://evil.example", `${ORIGIN}.evil.example`]) {
      const headers: Record<string, string> = { cookie: await sessionCookie(), "sec-websocket-protocol": "oc.live.v1" };
      if (origin) headers.origin = origin;
      expect((await worker.fetch(liveRequest(headers), env, ctx())).status).toBe(403);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Live's credential check", () => {
  const credentials = (env: Env) => new LiveCredentials(ctx(), env);
  const check = async (env: Env, body: { check?: string[]; token?: string }) =>
    body.token !== undefined ? { principal: await credentials(env).principal(body.token) } : { revoked: await credentials(env).revoked(body.check!) };

  it("names the credentials that no longer verify", async () => {
    const { db, env } = seeded();
    const kept = await addKey(db);
    const expired = await addKey(db, { expiresAt: 1_000 });
    const future = Math.floor(Date.now() / 1000) + 3600;
    const cookie = `ck:${ORG}:${USER}:${future}:0011223344556677`;
    const stale = `ck:${ORG}:${USER}:1000:0011223344556677`;
    const stranger = `ck:${ORG}:user_someone:${future}:0011223344556677`;
    // A person's key verifies only while they are a member (main #1215).
    const orphan = await addKey(db, { createdBy: "user_someone" });
    expect(await check(env, { check: [kept.id, expired.id, "key-deleted", cookie, stale, stranger, orphan.id] })).toEqual({ revoked: [expired.id, "key-deleted", stale, stranger, orphan.id] });
  });
});

describe("the Mac app's sign-in: PKCE, refresh, devices", () => {
  const REDIRECT = "http://127.0.0.1:53682/callback";

  async function pkce(): Promise<{ verifier: string; challenge: string }> {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    return { verifier, challenge };
  }

  function authorizeURL(challenge: string, redirect = REDIRECT): string {
    const u = new URL(`${ORIGIN}/auth/app/authorize`);
    u.search = new URLSearchParams({
      response_type: "code",
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st-1",
      device_name: "Igor's MacBook",
    }).toString();
    return u.toString();
  }

  const tokenRequest = (fields: Record<string, string>) =>
    new Request(`${ORIGIN}/auth/app/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });

  async function codeFor(env: Env, challenge: string): Promise<string> {
    const res = await worker.fetch(new Request(authorizeURL(challenge), { headers: { cookie: await sessionCookie() } }), env, ctx());
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("location")!);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("st-1");
    return back.searchParams.get("code")!;
  }

  it("sends a signed-out browser to sign in first, and refuses any redirect but the loopback", async () => {
    const { env } = seeded();
    const { challenge } = await pkce();
    const res = await worker.fetch(new Request(authorizeURL(challenge)), env, ctx());
    expect(res.status).toBe(302);
    const login = new URL(res.headers.get("location")!);
    expect(login.pathname).toBe("/auth/login");
    expect(login.searchParams.get("returnTo")).toBe(authorizeURL(challenge).slice(ORIGIN.length));
    for (const redirect of ["http://localhost:53682/callback", "https://127.0.0.1:53682/callback", "http://127.0.0.1:53682/other", "http://127.0.0.1/callback", "opencomputer://callback"]) {
      const bad = await worker.fetch(new Request(authorizeURL(challenge, redirect), { headers: { cookie: await sessionCookie() } }), env, ctx());
      expect(bad.status).toBe(400);
    }
  });

  it("with prompt=login, signs in again past the session the browser still holds, then comes back for the code", async () => {
    const { env } = seeded();
    const { challenge } = await pkce();
    const res = await worker.fetch(new Request(`${authorizeURL(challenge)}&prompt=login`, { headers: { cookie: await sessionCookie() } }), env, ctx());
    expect(res.status).toBe(302);
    const login = new URL(res.headers.get("location")!);
    expect(login.pathname).toBe("/auth/login");
    expect(login.searchParams.get("prompt")).toBe("login");
    expect(login.searchParams.get("returnTo")).toBe(authorizeURL(challenge).slice(ORIGIN.length));
  });

  it("returns the phone app's code to its own scheme, and its token exchange checks that redirect", async () => {
    const { env } = seeded();
    const PHONE = "dev.opencomputer.app:/callback";
    const { verifier, challenge } = await pkce();
    const res = await worker.fetch(new Request(authorizeURL(challenge, PHONE), { headers: { cookie: await sessionCookie() } }), env, ctx());
    expect(res.status).toBe(302);
    const location = res.headers.get("location")!;
    expect(location.startsWith(`${PHONE}?`)).toBe(true);
    const code = new URLSearchParams(location.slice(PHONE.length + 1)).get("code")!;
    expect(new URLSearchParams(location.slice(PHONE.length + 1)).get("state")).toBe("st-1");
    // The loopback is not this code's redirect.
    const wrong = await worker.fetch(tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT }), env, ctx());
    expect(wrong.status).toBe(400);
    const { verifier: v2, challenge: c2 } = await pkce();
    const again = await worker.fetch(new Request(authorizeURL(c2, PHONE), { headers: { cookie: await sessionCookie() } }), env, ctx());
    const code2 = new URLSearchParams(again.headers.get("location")!.slice(PHONE.length + 1)).get("code")!;
    const ok = await worker.fetch(tokenRequest({ grant_type: "authorization_code", code: code2, code_verifier: v2, redirect_uri: PHONE }), env, ctx());
    expect(ok.status).toBe(200);
    for (const redirect of ["dev.opencomputer.app://callback", "dev.opencomputer.app:/other", "com.evil:/callback"]) {
      const bad = await worker.fetch(new Request(authorizeURL(challenge, redirect), { headers: { cookie: await sessionCookie() } }), env, ctx());
      expect(bad.status).toBe(400);
    }
  });

  it("moves a signed-in app to another of its member's orgs", async () => {
    const { db, env } = seeded();
    const now = 1_790_000_000;
    db.prepare(
      "INSERT INTO orgs (id, name, slug, plan, home_cell, created_at, updated_at) VALUES ('org_two', 'Beta', 'beta', 'pro', 'c', ?, ?)",
    ).run(now, now);
    db.prepare("INSERT INTO org_memberships (org_id, user_id, role, created_at) VALUES ('org_two', ?, 'member', ?)").run(USER, now);
    db.prepare(
      "INSERT INTO orgs (id, name, slug, plan, home_cell, created_at, updated_at) VALUES ('org_other', 'Other', 'other', 'pro', 'c', ?, ?)",
    ).run(now, now);
    const { verifier, challenge } = await pkce();
    const code = await codeFor(env, challenge);
    const first = (await (
      await worker.fetch(tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT }), env, ctx())
    ).json()) as { access_token: string; refresh_token: string; device_id: string };

    // The orgs it may move to, and which one it is in.
    const listed = await worker.fetch(new Request(`${ORIGIN}/auth/app/orgs`, { headers: { authorization: `Bearer ${first.access_token}` } }), env, ctx());
    expect(listed.status).toBe(200);
    const { orgs } = (await listed.json()) as { orgs: { id: string; current: boolean }[] };
    expect(orgs.map((o) => [o.id, o.current]).sort()).toEqual([[ORG, true], ["org_two", false]]);
    expect((await worker.fetch(new Request(`${ORIGIN}/auth/app/orgs`), env, ctx())).status).toBe(401);

    // Not to an org they are not in, and not with a token that is not theirs.
    const refused = await worker.fetch(tokenRequest({ grant_type: "org_switch", refresh_token: first.refresh_token, org_id: "org_other" }), env, ctx());
    expect(refused.status).toBe(403);
    const forged = await worker.fetch(tokenRequest({ grant_type: "org_switch", refresh_token: "ocr_nope", org_id: "org_two" }), env, ctx());
    expect(forged.status).toBe(400);

    const res = await worker.fetch(tokenRequest({ grant_type: "org_switch", refresh_token: first.refresh_token, org_id: "org_two" }), env, ctx());
    expect(res.status).toBe(200);
    const moved = (await res.json()) as { access_token: string; refresh_token: string; device_id: string };
    expect(moved.device_id).toBe(first.device_id);
    expect(claims(moved.access_token)).toMatchObject({ org_id: "org_two", user_id: USER, dev: first.device_id });
    expect(db.prepare("SELECT org_id FROM app_devices WHERE id = ?").get(first.device_id)).toEqual({ org_id: "org_two" });

    // A lost reply: the old refresh token still works once, and now names the new org.
    const lost = await worker.fetch(tokenRequest({ grant_type: "refresh_token", refresh_token: first.refresh_token }), env, ctx());
    expect(lost.status).toBe(200);
    expect(claims(((await lost.json()) as { access_token: string }).access_token)).toMatchObject({ org_id: "org_two" });
  });

  it("runs code, token, refresh and revoke end to end", async () => {
    const { db, env } = seeded();
    const fetchMock = vi.fn().mockImplementation(async (url: string | URL) =>
      String(url).endsWith("/computer/live") ? upgraded() : Response.json({ protocol: 1 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    // A wrong verifier spends the code and gets nothing.
    const other = await pkce();
    const spent = await codeFor(env, other.challenge);
    const wrong = await worker.fetch(tokenRequest({ grant_type: "authorization_code", code: spent, code_verifier: (await pkce()).verifier, redirect_uri: REDIRECT }), env, ctx());
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { error: string }).error).toBe("invalid_grant");

    // The code.
    const { verifier, challenge } = await pkce();
    const code = await codeFor(env, challenge);
    expect(code).toBeTruthy();

    // The token.
    const exchange = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT };
    const res = await worker.fetch(tokenRequest(exchange), env, ctx());
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number; device_id: string; token_type: string };
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 900 });
    expect(tokens.device_id).toMatch(/^dev_/);
    const access = claims(tokens.access_token);
    expect(access).toMatchObject({ org_id: ORG, user_id: USER, dev: tokens.device_id });
    expect((access.exp as number) - (access.iat as number)).toBe(900);
    expect((await worker.fetch(tokenRequest(exchange), env, ctx())).status).toBe(400); // single use

    // The access token is a member's credential on the computer API, via app.
    expect((await worker.fetch(api("/feed", { headers: { authorization: `Bearer ${tokens.access_token}` } }), env, ctx())).status).toBe(200);
    expect(assertedPrincipal(fetchMock, fetchMock.mock.calls.length - 1)).toMatchObject({
      subject: SUBJECT,
      kind: "member",
      via: "app",
      scopes: ["sessions:read", "sessions:write", "asks:answer", "secrets:write", "work:read", "work:write"],
      credential: { id: tokens.device_id, expiresAt: (access.exp as number) * 1000 },
    });
    // ...and on /live, but never as a cookie.
    expect((await worker.fetch(liveRequest({ "sec-websocket-protocol": `oc.live.v1, oc.bearer.${tokens.access_token}` }), env, ctx())).status).toBe(101);
    expect((await worker.fetch(api("/feed", { headers: { cookie: `oc_session=${tokens.access_token}` } }), env, ctx())).status).toBe(401);

    // The refresh rotates.
    const refreshed = await worker.fetch(tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }), env, ctx());
    expect(refreshed.status).toBe(200);
    const lost = (await refreshed.json()) as { access_token: string; refresh_token: string; device_id: string };
    expect(lost.device_id).toBe(tokens.device_id);
    expect(lost.refresh_token).not.toBe(tokens.refresh_token);

    // That reply never arrived (the laptop slept): the old token still works,
    // as often as it takes, and the token that was lost does not.
    const refresh = (refresh_token: string) => worker.fetch(tokenRequest({ grant_type: "refresh_token", refresh_token }), env, ctx());
    expect((await refresh(tokens.refresh_token)).status).toBe(200);
    const retried = await refresh(tokens.refresh_token);
    expect(retried.status).toBe(200);
    const received = (await retried.json()) as typeof lost;
    expect((await refresh(lost.refresh_token)).status).toBe(400);

    // Once the replacement is used, the old one is spent.
    const used = await refresh(received.refresh_token);
    expect(used.status).toBe(200);
    const next = (await used.json()) as typeof lost;
    expect((await refresh(tokens.refresh_token)).status).toBe(400);

    // Live's check knows the device and its token.
    const liveCheck = async (body: { check?: string[]; token?: string }) => {
      const credentials = new LiveCredentials(ctx(), env);
      return body.token !== undefined ? { principal: await credentials.principal(body.token) } : { revoked: await credentials.revoked(body.check!) };
    };
    expect(await liveCheck({ token: next.access_token })).toMatchObject({ principal: { via: "app", credential: { id: tokens.device_id } } });
    expect(await liveCheck({ check: [tokens.device_id] })).toEqual({ revoked: [] });

    // The devices, and the revoke.
    const cookie = await sessionCookie();
    const list = await worker.fetch(new Request(`${ORIGIN}/auth/app/devices`, { headers: { cookie } }), env, ctx());
    expect(await list.json()).toMatchObject({ devices: [{ id: tokens.device_id, name: "Igor's MacBook" }] });
    const devicePath = `${ORIGIN}/auth/app/devices/${tokens.device_id}`;
    expect((await worker.fetch(new Request(devicePath, { method: "DELETE", headers: { cookie } }), env, ctx())).status).toBe(401); // no Origin
    const { ctx: revokeCtx, settle } = settlingCtx();
    expect((await worker.fetch(new Request(devicePath, { method: "DELETE", headers: { cookie, origin: ORIGIN } }), env, revokeCtx)).status).toBe(204);
    await settle();
    const revoke = (fetchMock.mock.calls as [string, RequestInit][]).find(([url]) => String(url) === `${BLUE}/v1/internal/live/revoke`);
    expect(JSON.parse(String(revoke![1].body))).toEqual({ org: ORG, credentialId: tokens.device_id });

    expect((await worker.fetch(tokenRequest({ grant_type: "refresh_token", refresh_token: next.refresh_token }), env, ctx())).status).toBe(400);
    expect(await liveCheck({ check: [tokens.device_id] })).toEqual({ revoked: [tokens.device_id] });
    expect(await liveCheck({ token: next.access_token })).toEqual({ principal: null });
    expect((await worker.fetch(liveRequest({ "sec-websocket-protocol": `oc.live.v1, oc.bearer.${next.access_token}` }), env, ctx())).status).toBe(401);
    expect(db.prepare("SELECT COUNT(*) AS n FROM app_devices").get()).toEqual({ n: 0 });
  });
});
