import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { AccountDurableObject } from "../src/edge/account-do.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { gitHubAppName } from "../src/edge/github-apps.js";
import { type InstallLink, openAddress, openInstallLink, sealAddress, sealInstallLink } from "../src/slack-api/bot-address.js";
import { routeComputerApi } from "../src/http/api/dispatch.js";
import { routeBotGitHubPublic } from "../src/http/github/bot-apps.js";
import { memberId } from "../src/ids/session-ids.js";

/** A published bot's own GitHub App (design 034): the real routes, Org, Computer and Account object; GitHub is a fake that checks who signed. */

const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject>; COMPUTERS: DurableObjectNamespace; ACCOUNTS: DurableObjectNamespace<AccountDurableObject> };
vi.setConfig({ testTimeout: 30_000 });

const EDGE_SECRET = "test-managed-agent-secret-at-least-32-bytes";
const OWNER = "user_owner";
const ACME = { id: 10, login: "acme", type: "Organization" };
const BETA = { id: 20, login: "beta", type: "Organization" };
type Account = typeof ACME;

// ------------------------------------------------------------------ GitHub

interface Installation { account: Account; suspended: boolean; repos: { id: number; full_name: string }[] }
interface App { id: number; key: CryptoKeyPair; pem: string; installations: Map<number, Installation> }

let keys: { key: CryptoKeyPair; pem: string }[];
const newKey = async () => {
  const key = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", key.privateKey)) as ArrayBuffer);
  return { key, pem: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----` };
};
const WEBHOOK_SECRET = "the-webhook-secret";
const CLIENT_SECRET = "the-client-secret";

let apps: Map<number, App>;
/** What a manifest's code is exchanged for; the App is registered with it. */
let conversion: { owner: Account; webhook_secret: string | null; status: number; public?: boolean; permissions: Record<string, string> };
const AS_ASKED = { contents: "write", pull_requests: "write", metadata: "read" };
/** Where the App made last sends its webhooks: what our manifest named, unless a test says another. */
let reportsTo: string | null;
let asked: { what: string; by: string }[];
/** Answers this instead, or waits first. */
let instead: (what: string) => Response | undefined | Promise<Response | undefined>;
let userSees: number[];
/** The codes of GitHub's sign-in that were exchanged: each is good once. */
let spent: Set<string>;
let revoked: string[];
let serial = 0;
const logged: string[] = [];

/** The App whose key signed; GitHub tells an App nothing of another's installations. */
async function signer(authorization: string): Promise<App | null> {
  const [head, body, signature] = authorization.replace("Bearer ", "").split(".");
  if (!signature) return null;
  const bytes = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const app = apps.get(Number(JSON.parse(new TextDecoder().decode(bytes(body!))).iss));
  return app && (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", app.key.publicKey, bytes(signature), new TextEncoder().encode(`${head}.${body}`))) ? app : null;
}
const summary = (app: App, id: number, it: Installation) => ({ id, app_id: app.id, account: it.account, repository_selection: "selected", suspended_at: it.suspended ? "2026-01-01T00:00:00Z" : null, permissions: AS_ASKED });

async function gitHub(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const what = `${request.method} ${url.pathname}`;
  const auth = request.headers.get("authorization") ?? "";
  const app = url.pathname.startsWith("/app/") ? await signer(auth) : null;
  asked.push({ what, by: app ? String(app.id) : "" });
  const other = await instead(what);
  if (other) return other;
  if (/^\/app-manifests\/.+\/conversions$/.test(url.pathname)) {
    if (conversion.status !== 201) return new Response("{}", { status: conversion.status });
    const id = 5000 + ++serial;
    const made: App = { id, ...keys[1 + (serial % 2)]!, installations: new Map() };
    apps.set(id, made);
    return Response.json({ id, slug: `acme-releases-${id}`, name: `acme-releases-${id}`, client_id: `Iv1.${id}`, client_secret: CLIENT_SECRET, webhook_secret: conversion.webhook_secret, pem: made.pem, owner: conversion.owner, permissions: conversion.permissions, public: conversion.public }, { status: 201 });
  }
  if (url.pathname === "/login/oauth/access_token") {
    const text = new TextDecoder().decode(await request.arrayBuffer());
    const code = new URLSearchParams(text).get("code")!;
    const fresh = !spent.has(code);
    if (code !== "good") spent.add(code);
    return Response.json(text.includes(CLIENT_SECRET) && code.startsWith("good") && fresh ? { access_token: "ghu_the-persons-token" } : { error: "bad_verification_code" });
  }
  if (url.pathname === "/user/installations") {
    const all = [...apps.values()].flatMap((a) => [...a.installations].map(([id, it]) => summary(a, id, it)));
    return Response.json({ installations: all.filter(({ id }) => userSees.includes(id)) });
  }
  if (url.pathname === "/installation/repositories") {
    const id = Number(/ghs_(\d+)_/.exec(auth)?.[1]);
    const repos = [...apps.values()].flatMap((a) => a.installations.get(id)?.repos ?? []);
    return Response.json({ total_count: repos.length, repository_selection: "selected", repositories: repos.map((r) => ({ ...r, private: true, default_branch: "main", archived: false })) });
  }
  if (what === "DELETE /installation/token") {
    revoked.push(auth.replace("Bearer ", ""));
    return new Response(null, { status: 204 });
  }
  if (!url.pathname.startsWith("/app/")) throw new Error(`Unexpected GitHub request: ${what}`);
  if (!app) return Response.json({ message: "Bad credentials" }, { status: 401 });
  if (what === "GET /app/hook/config") return Response.json({ url: reportsTo });
  if (what === "GET /app/installations") return Response.json([...app.installations].map(([id, it]) => summary(app, id, it)));
  const id = Number(url.pathname.split("/")[3]);
  const it = app.installations.get(id);
  if (!it) return Response.json({ message: "Not Found" }, { status: 404 });
  if (request.method === "DELETE") return app.installations.delete(id), new Response(null, { status: 204 });
  if (request.method === "GET") return Response.json(summary(app, id, it));
  if (it.suspended) return Response.json({ message: "This installation has been suspended" }, { status: 403 });
  return Response.json({ token: `ghs_${id}_${++serial}`, expires_at: new Date(Date.now() + 3_600_000).toISOString(), repositories: it.repos }, { status: 201 });
}

beforeAll(async () => {
  keys = await Promise.all([newKey(), newKey(), newKey()]);
});
/** The environment's App, which is the organization's: the Account object reads it from its bindings. */
const ORG_APP = 4242;
const orgApp = (values: Record<string, string> | null) =>
  runInDurableObject(bindings.ACCOUNTS.getByName("env"), (instance) => {
    const to = (instance as unknown as { env: Record<string, string> }).env;
    for (const name of ["OC_GITHUB_APP_ID", "OC_GITHUB_APP_SLUG", "OC_GITHUB_APP_PRIVATE_KEY", "OC_GITHUB_APP_CLIENT_ID", "OC_GITHUB_APP_CLIENT_SECRET"]) {
      if (values) to[name] = values[name]!;
      else delete to[name];
    }
  });
beforeEach(async () => {
  apps = new Map([[ORG_APP, { id: ORG_APP, ...keys[0]!, installations: new Map() }]]);
  conversion = { owner: ACME, webhook_secret: WEBHOOK_SECRET, status: 201, permissions: AS_ASKED };
  spent = new Set();
  [asked, userSees, revoked, logged.length] = [[], [], [], 0];
  instead = () => undefined;
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return ["github.com", "api.github.com"].includes(new URL(request.url).hostname) ? gitHub(request) : real(request);
  });
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
  await orgApp({ OC_GITHUB_APP_ID: String(ORG_APP), OC_GITHUB_APP_SLUG: "opencomputer-test", OC_GITHUB_APP_PRIVATE_KEY: keys[0]!.pem, OC_GITHUB_APP_CLIENT_ID: "client-id", OC_GITHUB_APP_CLIENT_SECRET: "org-client-secret" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(() => orgApp(null));

// ------------------------------------------------------------------ an organization with a bot

let worlds = 0;
const WEB = { id: 101, full_name: "acme/web" };
const DOCS = { id: 201, full_name: "beta/docs" };

/** `accounts`: where the organization's App is installed. */
async function world(o: { published?: boolean; accounts?: Account[] } = {}) {
  const org = `org_botgithub${++worlds}`;
  const owner = await memberId(OWNER);
  const person = (subject: string, over: Partial<Principal> = {}): Principal => ({ org, subject, kind: "member", via: "app", scopes: ["sessions:read", "sessions:write"], audiences: ["org", `member:${subject}`], admin: false, credential: { id: "s_1", expiresAt: null }, ...over });
  const call = async (method: string, path: string, body?: unknown, by: Principal = person(owner)): Promise<{ status: number; body: any }> => {
    const url = new URL(`https://blue.test/v1/computer${path}`);
    const identity = { kind: "user", userId: "user_1", accountId: org, organizationId: org, ocPrincipal: by } as RequestIdentity;
    const request = new Request(url, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await routeComputerApi(request, env as never, identity, org, { computerApi: vi.fn() } as never, url.pathname.slice("/v1/computer".length));
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const inOrg = <T>(fn: (sql: Sql) => T) => runInDurableObject(bindings.ORGS.getByName(org), (_i, state) => fn(sqlOf(state.storage)));
  const accountObject = bindings.ACCOUNTS.getByName(org);
  const inAccount = <T>(fn: (sql: SqlStorage) => T) => runInDurableObject(accountObject, (_i, state) => fn(state.storage.sql));
  const computer = bindings.COMPUTERS.getByName(org);
  const bot = (await call("POST", "/bots", { name: "Releases" })).body.id as string;
  const machine = await inOrg((sql) => {
    if (o.published !== false) sql.exec("UPDATE session SET bot_audience = '\"org\"', subject = 'bot:' || id, opened_at = 1, audience = 'org' WHERE id = ?", bot);
    return sql.exec("SELECT machine FROM session WHERE id = ?", bot)[0]!.machine as string;
  });
  expect(machine).toBe(org);
  await runInDurableObject(computer, (_i, state) => void state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('accountId', ?)", org));

  /** The organization's own installation in an account. */
  const connect = (account: Account, id: number, accountId: number | null = account.id) => {
    apps.get(ORG_APP)!.installations.set(id, { account, suspended: false, repos: account === BETA ? [DOCS] : [WEB] });
    return inAccount((sql) => void sql.exec(
      `INSERT INTO github_installations (id, github_installation_id, holder, github_app_id, github_account_id, account_login, account_type, repository_selection, state, created_at, updated_at)
       VALUES (?, ?, 'org', ?, ?, ?, 'Organization', 'selected', 'active', '2026-01-01', '2026-01-01')`,
      `ghi_org_${account.login}`, id, ORG_APP, accountId, account.login,
    ));
  };
  const base = worlds * 1000;
  for (const [i, account] of (o.accounts ?? [ACME]).entries()) await connect(account, base + i + 1);

  const session = { org_id: org, user_id: OWNER };
  /** A browser comes to one of our addresses; `as`: who api-edge says is signed in there. */
  const visit = async (address: string, as: Record<string, unknown> | null = session): Promise<Response> => {
    const url = new URL(address);
    const token = as && (await new SignJWT(as).setProtectedHeader({ alg: "HS256" }).setIssuer("opencomputer-edge").setAudience("managedagents").setIssuedAt().setExpirationTime("2m").sign(new TextEncoder().encode(EDGE_SECRET)));
    const request = new Request(`https://blue.test${url.pathname.replace("/api/managed-agents/", "/v1/")}${url.search}`, token ? { headers: { "x-opencomputer-agent-token": token } } : {});
    return (await routeBotGitHubPublic(request, publicEnv))!;
  };
  const landed = async (address: string, as?: Record<string, unknown> | null) => {
    const res = await visit(address, as);
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    return to.hostname === "github.com" ? to.toString() : to.pathname + to.search;
  };
  const at = `/bots/${bot}/github`;
  const get = (by?: Principal) => call("GET", at, undefined, by);
  const add = (body?: unknown, by?: Principal) => call("POST", at, body, by);
  const remove = (by?: Principal) => call("DELETE", at, undefined, by);
  const row = () => inAccount((sql) => sql.exec("SELECT * FROM github_apps WHERE removed_at IS NULL").toArray()[0] as Record<string, any> | undefined);

  /** The page of ours, as the browser gets it: the manifest, and the link GitHub sends back. */
  const form = async (createUrl: string) => {
    const res = await visit(createUrl);
    const page = await res.text();
    const plain = (text: string) => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
    const manifest = JSON.parse(plain(/name="manifest" value="([^"]+)"/.exec(page)![1]!));
    reportsTo = manifest.hook_attributes.url;
    return { res, action: new URL(plain(/action="([^"]+)"/.exec(page)![1]!)), manifest };
  };
  const returned = (page: "created" | "installed", state: string, more: Record<string, string>) => `https://x.test/api/managed-agents/github/apps/${page}?${new URLSearchParams({ state, ...more })}`;
  /** The first click. */
  const create = async (body?: unknown) => {
    const { action, manifest } = await form((await add(body)).body.createUrl);
    const next = await landed(returned("created", action.searchParams.get("state")!, { code: "good" }));
    return { next, manifest, app: [...apps.values()].at(-1)! };
  };
  /** The person installs it at GitHub, on `repos`. */
  const install = (app: App, id: number, account: Account = ACME, repos = [WEB]) => {
    app.installations.set(id, { account, suspended: false, repos });
    userSees.push(id);
  };
  const stateIn = (address: string) => new URL(address).searchParams.get("state")!;
  /** All three. */
  const bound = async (repos = [WEB], body?: unknown) => {
    const { next, manifest, app } = await create(body);
    const id = base + 500 + ++serial;
    install(app, id, ACME, repos);
    expect(await landed(returned("installed", stateIn(next), { code: "good", installation_id: String(id) }))).toBe(`${page}?github=connected`);
    await drained();
    return { app, id, hook: manifest.hook_attributes.url as string };
  };
  /** What Org owes the others is sent. */
  const drained = () => runInDurableObject(bindings.ORGS.getByName(org), (o) => o.drain());
  const page = `/computer/work/t/${bot}`;
  const hook = async (address: string, event: string, body: Record<string, unknown>, secret = WEBHOOK_SECRET) => {
    const text = JSON.stringify(body);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const request = new Request(`https://blue.test${new URL(address).pathname.replace("/api/managed-agents/", "/v1/")}`, { method: "POST", headers: { "x-github-event": event, "x-hub-signature-256": `sha256=${mac}` }, body: text });
    return (await routeBotGitHubPublic(request, publicEnv))!.status;
  };
  /** A token as the bot's computer asks for one, and the App that signed for it. */
  const token = async (repo = "acme/web") => {
    asked.length = 0;
    const given = await runInDurableObject(computer, (instance) => (instance as any).mintBotToken(bot, [repo], undefined).then((t: { token: string }) => t.token, (e: Error) => `refused: ${e.message}`) as Promise<string>);
    return { given, by: asked.filter((a) => a.what.endsWith("/access_tokens")).at(-1)?.by };
  };
  const mayUse = (id: number) => runInDurableObject(computer, (instance) => (instance as any).putBotRepository(bot, id, "write"));
  const settings = () => runInDurableObject(computer, (_i, state) => Object.fromEntries(state.storage.sql.exec<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE '%' || ?", bot).toArray().map((s) => [s.key, s.value])));
  return { org, bot, owner, person, call, inOrg, inAccount, accountObject, computer, connect, visit, landed, get, add, remove, row, form, returned, create, install, stateIn, bound, page, hook, token, mayUse, settings, session, drained };
}
const publicEnv = { ...env, OC_MANAGED_AGENTS_SECRET: EDGE_SECRET, OC_MANAGED_AGENTS_ONLY: "true" } as never;
const error = (r: { status: number; body: any }) => [r.status, r.body?.error?.code, r.body?.error?.reason ?? r.body?.error?.field];

// ------------------------------------------------------------------ the three clicks

describe("a published bot's own GitHub App", () => {
  it("is created, installed and bound in three clicks, and none of its secrets is told", async () => {
    const w = await world();
    expect((await w.get()).body).toEqual({ state: "none" });
    const added = await w.add();
    expect(added).toMatchObject({ status: 201, body: { state: "awaiting_creation", account: { id: 10, login: "acme" }, createUrl: expect.stringContaining("/api/managed-agents/github/apps/create?state=") } });
    // The same again takes up what is under way.
    expect(await w.add()).toMatchObject({ status: 200, body: { id: added.body.id } });

    const { res, action, manifest } = await w.form(added.body.createUrl);
    expect([res.status, res.headers.get("cache-control"), res.headers.get("content-security-policy")]).toEqual([200, "no-store", expect.stringContaining("form-action https://github.com;")]);
    expect(action.origin + action.pathname).toBe("https://github.com/organizations/acme/settings/apps/new");
    expect(manifest).toMatchObject({ name: "acme-releases", public: false, request_oauth_on_install: true, default_events: [], default_permissions: { contents: "write", pull_requests: "write", metadata: "read" }, hook_attributes: { active: true } });
    expect(Object.keys(manifest.default_permissions)).toHaveLength(3);

    const next = await w.landed(w.returned("created", action.searchParams.get("state")!, { code: "good" }));
    const app = [...apps.values()].at(-1)!;
    expect(next).toContain(`https://github.com/apps/acme-releases-${app.id}/installations/new?state=`);
    expect((await w.get()).body).toMatchObject({ state: "awaiting_install", app: { id: app.id, settingsUrl: `https://github.com/organizations/acme/settings/apps/acme-releases-${app.id}` }, installUrl: expect.any(String) });

    w.install(app, 9001);
    expect(await w.landed(w.returned("installed", w.stateIn(next), { code: "good", installation_id: "9001" }))).toBe(`${w.page}?github=connected`);
    const active = (await w.get()).body;
    expect(active).toMatchObject({ state: "active", app: { slug: `acme-releases-${app.id}` } });
    expect(active).not.toHaveProperty("installUrl");
    expect(error(await w.add())).toEqual([409, "refused", "exists"]);

    // Kept sealed, and in no answer and no log.
    const kept = JSON.stringify(await w.row());
    const pem = app.pem.split("\n")[1]!.slice(0, 60);
    for (const secret of [pem, CLIENT_SECRET, WEBHOOK_SECRET]) expect([kept, JSON.stringify(active), logged.join("\n")].some((text) => text.includes(secret))).toBe(false);
  });

  it("names it for the account and the bot, in what GitHub allows", () => {
    expect([gitHubAppName("acme", "Releases"), gitHubAppName("acme", "Déjà vu!"), gitHubAppName("acme", "日本")]).toEqual(["acme-releases", "acme-d-j-vu", "acme-bot"]);
    expect(gitHubAppName("a-very-long-organization-name-indeed", "a very long name for a bot").length).toBeLessThanOrEqual(34);
  });

  it("asks which GitHub account when there are several, and refuses one that is not connected", async () => {
    const w = await world({ accounts: [ACME, BETA] });
    const which = await w.add();
    expect(error(which)).toEqual([409, "refused", "account_ambiguous"]);
    expect(which.body.error.accounts).toEqual([{ id: 10, login: "acme" }, { id: 20, login: "beta" }]);
    expect([error(await w.add({ account: 30 })), error(await w.add({ account: "acme" }))]).toEqual(Array(2).fill([400, "invalid_request", "account"]));
    expect((await w.add({ account: 20 })).body.account).toEqual({ id: 20, login: "beta" });
    expect(error(await w.add({ account: 10 }))).toEqual([409, "refused", "other_under_way"]);
    expect(error(await (await world({ accounts: [] })).add())).toEqual([409, "refused", "github_not_connected"]);
  });

  it("is the owner's to add; others read it without the links, an admin may take it away, and a private bot has none", async () => {
    const w = await world();
    await w.add();
    const other = w.person("usr_b");
    const nobody = w.person(await memberId(""), { kind: "key", via: "api" });
    const seen = await w.get(other);
    expect([seen.body.state, "createUrl" in seen.body]).toEqual(["awaiting_creation", false]);
    expect([(await w.add(undefined, other)).status, (await w.remove(other)).status, (await w.add(undefined, nobody)).status]).toEqual([403, 403, 403]);
    const admin = w.person("usr_admin", { admin: true });
    expect([(await w.add(undefined, admin)).status, (await w.remove(admin)).status]).toEqual([403, 200]);

    const p = await world({ published: false });
    expect((await p.get()).body).toEqual({ state: "none" });
    expect(error(await p.add())).toEqual([409, "refused", "not_published"]);
  });

  it("takes a link once, from the person it was given to, and only while they may", async () => {
    const w = await world();
    const { action } = await w.form((await w.add()).body.createUrl);
    const back = w.returned("created", action.searchParams.get("state")!, { code: "good" });
    for (const as of [null, { org_id: w.org, user_id: "user_other" }, { org_id: "org_other", user_id: OWNER }]) expect(await w.landed(back, as)).toBe("/?github=error&reason=other_person");
    expect(await w.landed(w.returned("created", "made-up", { code: "good" }))).toBe("/?github=error&reason=invalid_state");
    expect(asked).toEqual([]);

    await w.inOrg((sql) => sql.exec("UPDATE session SET owner = 'usr_b' WHERE id = ?", w.bot));
    expect(await w.landed(back)).toBe(`${w.page}?github=error&reason=not_allowed`);
    await w.inOrg((sql) => sql.exec("UPDATE session SET owner = ? WHERE id = ?", w.owner, w.bot));
    // GitHub's page left without creating: the link still works.
    expect(await w.landed(w.returned("created", action.searchParams.get("state")!, {}))).toBe(`${w.page}?github=error&reason=not_created`);

    expect(await w.landed(back)).toContain("https://github.com/apps/");
    expect(await w.landed(back)).toBe(`${w.page}?github=error&reason=invalid_state`);
    expect(asked.filter((a) => a.what.includes("conversions"))).toHaveLength(1);
    // A link of an attempt that was removed opens nothing of the next.
    const old = (await w.get()).body.installUrl;
    await w.remove();
    await w.create();
    expect(await w.landed(w.returned("installed", w.stateIn(old), { code: "good", installation_id: "1" }))).toBe(`${w.page}?github=error&reason=invalid_state`);
  });

  it("fails where GitHub hands over nothing to use, keeps no secret of it, and starts again", async () => {
    const w = await world();
    const attempt = async (how: Partial<typeof conversion>) => {
      conversion = { owner: ACME, webhook_secret: WEBHOOK_SECRET, status: 201, permissions: AS_ASKED, ...how };
      const { next } = await w.create();
      const row = await w.row();
      expect([row!.private_key, row!.client_secret, row!.webhook_secret]).toEqual([null, null, null]);
      return [next.split("reason=")[1], (await w.get()).body.state, (await w.get()).body.failure.code];
    };
    expect(await attempt({ status: 404 })).toEqual(["not_created", "failed", "expired"]);
    expect(await attempt({ owner: BETA })).toEqual(["other_account", "failed", "other_account"]);
    expect(await attempt({ webhook_secret: null })).toEqual(["not_created", "failed", "no_webhook_secret"]);
    // What our manifest does not ask for: others could install it, or it may do more.
    expect(await attempt({ public: true })).toEqual(["not_created", "failed", "not_as_asked"]);
    expect((await w.get()).body.failure.message).toContain("anyone could install it");
    for (const more of [{ workflows: "write" }, { metadata: "write" }, { contents: "admin" }] as Record<string, string>[]) expect(await attempt({ permissions: { ...AS_ASKED, ...more } })).toEqual(["not_created", "failed", "not_as_asked"]);
    expect((await w.remove()).body).toMatchObject({ github: "none", app: { id: expect.any(Number) }, message: expect.stringContaining("yours to delete") });
    expect((await w.add()).body.state).toBe("awaiting_creation");
    // Nobody came back within the hour.
    await w.inAccount((sql) => void sql.exec("UPDATE github_apps SET since = ?", new Date(Date.now() - 61 * 60_000).toISOString()));
    expect((await w.get()).body).toMatchObject({ state: "failed", failure: { code: "expired" } });
  });

  it("keeps the link good while GitHub does not answer, and Try again goes on from there", async () => {
    const w = await world();
    const { action } = await w.form((await w.add()).body.createUrl);
    const down = async (address: string, answer: typeof instead) => {
      instead = answer;
      const res = await w.visit(address);
      instead = () => undefined;
      const again = /href="([^"]+)"/.exec(await res.text())![1]!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
      expect(res.status).toBe(503);
      return new URL(again, address).toString();
    };
    let back = w.returned("created", action.searchParams.get("state")!, { code: "good" });
    for (const answer of [() => new Response(null, { status: 502 }), () => new Response(null, { status: 429 }), () => new Response(null, { status: 403, headers: { "retry-after": "60" } })]) expect(await down(back, answer)).toBe(back);
    expect((await w.get()).body.state).toBe("awaiting_creation");
    const next = await w.landed(back);
    w.install([...apps.values()].at(-1)!, 9301);
    // The code of a sign-in is good once, and may be spent: the person signs in again, and comes back with another.
    let state = w.stateIn(next);
    let code = 0;
    const answers = [() => new Response(null, { status: 502 }), () => new Response(null, { status: 429 }), () => new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999" } })];
    for (const path of ["GET /app/hook/config", "POST /login/oauth/access_token", "GET /user/installations"]) {
      for (const answer of answers) {
        const to = await down(w.returned("installed", state, { code: `good-${++code}`, installation_id: "9301" }), (what) => (what === path ? answer() : undefined));
        expect(to).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize\?/);
        state = w.stateIn(to);
      }
    }
    expect((await w.get()).body.state).toBe("awaiting_install");
    // GitHub's sign-in names no installation.
    expect(await w.landed(w.returned("installed", state, { code: "good-last" }))).toBe(`${w.page}?github=connected`);
  });

  it("takes an answer that used up GitHub's limit for the answer it is", async () => {
    const w = await world();
    const { action } = await w.form((await w.add()).body.createUrl);
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init);
      return new URL(input instanceof Request ? input.url : input).hostname === "api.github.com" ? new Response(res.body, { status: res.status, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999" } }) : res;
    });
    expect(await w.landed(w.returned("created", action.searchParams.get("state")!, { code: "good" }))).toContain("https://github.com/apps/");
    expect(asked.filter((a) => a.what.includes("conversions"))).toHaveLength(1);
  });

  it("fails, and is not left waiting, where what GitHub handed over cannot be taken", async () => {
    const w = await world();
    instead = (what) => (what.includes("/conversions") ? new Response("{", { status: 201 }) : undefined);
    const { next } = await w.create();
    expect(next).toBe(`${w.page}?github=error&reason=not_created`);
    expect((await w.get()).body).toMatchObject({ state: "failed", failure: { code: "expired" } });
    instead = () => undefined;
    expect((await w.add()).body.state).toBe("awaiting_creation");
  });

  it("serves the form for no link that was taken", async () => {
    const w = await world();
    const { createUrl } = (await w.add()).body;
    await w.inAccount((sql) => void sql.exec("UPDATE github_apps SET returns = returns + 1"));
    expect(await w.landed(createUrl)).toBe(`${w.page}?github=error&reason=invalid_state`);
  });

  it("binds no App that reports to the address of another attempt, or of another organization", async () => {
    const w = await world();
    const { app, next, manifest } = await w.create();
    const key = (env as unknown as { BLUE_CHANNEL_ENCRYPTION_KEY: string }).BLUE_CHANNEL_ENCRYPTION_KEY;
    const ours = manifest.hook_attributes.url as string;
    const [before, address] = [ours.slice(0, ours.lastIndexOf("/") + 1), ours.slice(ours.lastIndexOf("/") + 1)];
    const mine = (await openAddress("github", address, key))!;
    expect(mine).toEqual({ org: w.org, attempt: (await w.row())!.id });
    w.install(app, 9501);
    let state = w.stateIn(next);
    for (const other of [{ ...mine, attempt: "gha_another" }, { ...mine, org: "org_another" }]) {
      reportsTo = before + (await sealAddress("github", other, key));
      expect(await w.landed(w.returned("installed", state, { code: "good", installation_id: "9501" }))).toBe(`${w.page}?github=error&reason=not_installed`);
      expect((await w.get()).body.failure.code).toBe("not_as_asked");
      await w.inAccount((sql) => void sql.exec("UPDATE github_apps SET failure = NULL"));
      state = w.stateIn((await w.get()).body.installUrl);
    }
    reportsTo = ours;
    expect(await w.landed(w.returned("installed", state, { code: "good", installation_id: "9501" }))).toBe(`${w.page}?github=connected`);
  });

  it("binds no App that reports to another address than ours, and uninstalls it", async () => {
    const w = await world();
    const { next, app } = await w.create();
    w.install(app, 9401);
    reportsTo = "https://elsewhere.test/hook";
    expect(await w.landed(w.returned("installed", w.stateIn(next), { code: "good", installation_id: "9401" }))).toBe(`${w.page}?github=error&reason=not_installed`);
    expect((await w.get()).body).toMatchObject({ state: "failed", app: { id: app.id }, failure: { code: "not_as_asked", message: expect.stringContaining("another address") } });
    // Started again, the one before is still ours to uninstall.
    expect((await w.add()).body.state).toBe("awaiting_creation");
    // The alarm is due at once, and may be at it already.
    await runDurableObjectAlarm(w.accountObject);
    await vi.waitFor(async () => expect([await w.inAccount((sql) => sql.exec("SELECT id FROM github_apps WHERE removed_at IS NOT NULL").toArray()), app.installations.size]).toEqual([[], 0]));
  });

  it("binds only an installation the person can see, of this App, in this account", async () => {
    const w = await world();
    const { app } = await w.create();
    const come = async (more: Record<string, string>) => (await w.landed(w.returned("installed", w.stateIn((await w.get()).body.installUrl), more))).split("reason=")[1];
    // A member who may not install it asked an owner to.
    expect(await come({ setup_action: "request" })).toBe("not_installed");
    expect(await come({ code: "bad", installation_id: "9101" })).toBe("not_installed");
    // Each link once, also where nothing came of it.
    const used = w.stateIn((await w.get()).body.installUrl);
    for (const reason of ["not_installed", "invalid_state"]) expect(await w.landed(w.returned("installed", used, { code: "bad", installation_id: "9101" }))).toContain(`reason=${reason}`);
    // One that names this attempt for another bot of the same owner opens nothing.
    const key = (env as unknown as { BLUE_CHANNEL_ENCRYPTION_KEY: string }).BLUE_CHANNEL_ENCRYPTION_KEY;
    const another = (await w.call("POST", "/bots", { name: "Another" })).body.id as string;
    await w.inOrg((sql) => sql.exec("UPDATE session SET bot_audience = '\"org\"', subject = 'bot:' || id, opened_at = 1, audience = 'org' WHERE id = ?", another));
    const mine = (await openInstallLink("github", w.stateIn((await w.get()).body.installUrl), key)) as InstallLink;
    expect(await w.landed(w.returned("installed", await sealInstallLink("github", { ...mine, bot: another }, key), { code: "good", installation_id: "9101" }))).toBe(`/computer/work/t/${another}?github=error&reason=invalid_state`);
    app.installations.set(9101, { account: ACME, suspended: false, repos: [WEB] });
    expect(await come({ code: "good", installation_id: "9101" })).toBe("not_installed");
    w.install(app, 9102, BETA);
    expect(await come({ code: "good", installation_id: "9102" })).toBe("other_account");
    w.install(apps.get(ORG_APP)!, 9103);
    expect(await come({ code: "good", installation_id: "9103" })).toBe("other_account");
    expect((await w.get()).body.state).toBe("awaiting_install");
    userSees.push(9101);
    expect(await come({ code: "good", installation_id: "9101" })).toBeUndefined();
    expect((await w.get()).body.state).toBe("active");
  });

  it("hears its own webhook: where to pick up an install, and that it is suspended, back or gone", async () => {
    const w = await world();
    const { manifest, app } = await w.create();
    const hook = manifest.hook_attributes.url;
    const installation = { id: 9201, app_id: app.id, account: { id: 10 } };
    w.install(app, 9201);
    expect(await w.hook(hook, "installation", { action: "created", installation }, "another-secret")).toBe(401);
    expect(await w.hook(`${hook.slice(0, -4)}AAAA`, "installation", { action: "created", installation })).toBe(404);
    expect((await w.row())!.seen_installation).toBeNull();
    expect(await w.hook(hook, "installation", { action: "created", installation: { ...installation, app_id: app.id + 1 } })).toBe(200);
    expect((await w.row())!.seen_installation).toBeNull();
    // Installed, and the person did not come back: they sign in with GitHub, which names no installation.
    expect(await w.hook(hook, "installation", { action: "created", installation })).toBe(200);
    const { state, installUrl } = (await w.get()).body;
    expect([state, installUrl.split("?")[0]]).toEqual(["awaiting_install", "https://github.com/login/oauth/authorize"]);
    expect(await w.landed(w.returned("installed", w.stateIn(installUrl), { code: "good" }))).toBe(`${w.page}?github=connected`);

    const after = async (action: string, id = 9201) => (await w.hook(hook, "installation", { action, installation: { ...installation, id } }), (await w.get(w.person("usr_b"))).body);
    expect((await after("suspend")).state).toBe("suspended");
    expect((await after("unsuspend")).state).toBe("active");
    // Another installation's end is not this one's; and what is gone does not come back.
    expect((await after("deleted", 9999)).state).toBe("active");
    expect(await after("deleted")).toMatchObject({ state: "failed", failure: { code: "removed_on_github" } });
    expect((await after("unsuspend")).state).toBe("failed");
    expect(error(await w.add())).toEqual([409, "refused", "exists"]);
  });

  it("uninstalls on removal; asks GitHub again where it did not answer, and a person where it refused", async () => {
    const w = await world();
    const first = await w.bound();
    expect((await w.remove()).body).toMatchObject({ removed: true, github: "uninstalled", app: { id: first.app.id }, message: expect.stringContaining("yours, to keep or to delete") });
    expect([first.app.installations.size, (await w.get()).body]).toEqual([0, { state: "none" }]);
    expect((await w.remove()).body).toEqual({ removed: true, github: "none" });

    const second = await w.bound();
    instead = (what) => (what.includes("/app/installations") ? new Response(null, { status: 503 }) : undefined);
    expect((await w.remove()).body.github).toBe("pending");
    // It acts for the bot no more, whatever GitHub does.
    expect((await w.get()).body).toEqual({ state: "none" });
    instead = () => undefined;
    await w.inAccount((sql) => void sql.exec("UPDATE github_apps SET retry_at = '2026-01-01'"));
    await runDurableObjectAlarm(w.accountObject);
    expect([second.app.installations.size, await w.inAccount((sql) => sql.exec("SELECT id FROM github_apps").toArray())]).toEqual([0, []]);

    await w.bound();
    instead = (what) => (what.startsWith("DELETE /app/installations") ? new Response(null, { status: 403 }) : undefined);
    expect((await w.remove()).body).toMatchObject({ github: "manual", message: expect.stringContaining("Delete it there") });
  });

  it("ends with its bot: marked Done, the App is uninstalled and forgotten, and nothing acts or starts any more", async () => {
    const w = await world();
    await w.mayUse(WEB.id);
    const { app, hook } = await w.bound();
    const { given } = await w.token();
    await runInDurableObject(bindings.ORGS.getByName(w.org), async (o) => expect(await o.mutate(w.person(w.owner), { name: "thread.done", args: { sid: w.bot }, idem: "d1" })).not.toHaveProperty("error"));
    await w.drained();
    expect([app.installations.size, await w.inAccount((sql) => sql.exec("SELECT id FROM github_apps").toArray())]).toEqual([0, []]);
    expect(await w.inAccount((sql) => sql.exec("SELECT holder FROM github_installations").toArray())).toEqual([{ holder: "org" }]);
    await vi.waitFor(() => expect(revoked).toContain(given));
    expect((await w.token()).given).toContain("refused");
    expect((await w.add()).status).toBe(409);
    expect(await w.hook(hook, "installation", { action: "created", installation: { id: 1, app_id: app.id, account: { id: 10 } } })).toBe(200);
    expect(await w.row()).toBeUndefined();
  });
});

// ------------------------------------------------------------------ whose token

describe("what acts for a bot with its own GitHub App", () => {
  // Matched by login, a bot whose own App is suspended could go on through the organization's.
  it("refuses an App while a connection of the organization's has no GitHub account id, and goes by no login", async () => {
    const w = await world({ accounts: [BETA] });
    await w.connect(ACME, 7001, null);
    // GitHub does not tell of it: gone there, or out of reach.
    apps.get(ORG_APP)!.installations.delete(7001);
    expect(error(await w.add({ account: 20 }))).toEqual([409, "refused", "github_reconnect"]);
    expect(await w.row()).toBeUndefined();
    // Not answered is not that: connecting again would not help, and trying again may.
    for (const status of [502, 429]) {
      instead = (what) => (what === "GET /app/installations/7001" ? new Response(null, { status }) : undefined);
      expect(error(await w.add({ account: 20 }))).toEqual([503, "unavailable", undefined]);
    }
    instead = () => undefined;
    // Told, the id is filled in, and no one has to connect again.
    apps.get(ORG_APP)!.installations.set(7001, { account: ACME, suspended: false, repos: [WEB] });
    await w.inAccount((sql) => void sql.exec("UPDATE github_installations SET github_app_id = NULL, account_login = 'acme-before' WHERE id = 'ghi_org_acme'"));
    expect((await w.add({ account: 10 })).body.account.id).toBe(10);
    expect(await w.inAccount((sql) => sql.exec("SELECT github_app_id AS app, github_account_id AS account FROM github_installations WHERE id = 'ghi_org_acme'").one())).toEqual({ app: ORG_APP, account: 10 });
    await w.bound([WEB], { account: 10 });
    const acting = await runInDurableObject(w.accountObject, (instance) => instance.listGitHubInstallations(w.bot).map((i) => [i.accountLogin, i.own ?? false]));
    expect(acting).toEqual([["acme", true], ["beta", false]]);
  });

  it("signs with its own key there and the organization's elsewhere, and holds to its own when that is suspended or refused", async () => {
    const w = await world({ accounts: [ACME, BETA] });
    await w.mayUse(WEB.id);
    await w.mayUse(DOCS.id);
    expect((await w.token()).by).toBe(String(ORG_APP));
    const { app, id } = await w.bound([WEB], { account: 10 });
    expect(await w.token()).toEqual({ given: expect.stringContaining(`ghs_${id}_`), by: String(app.id) });
    expect((await w.token("beta/docs")).by).toBe(String(ORG_APP));

    // GitHub knows the installation, and not the key: that says nothing of the installation.
    await runInDurableObject(w.computer, (_i, state) => void state.storage.sql.exec("DELETE FROM bot_tokens"));
    const { key } = app;
    app.key = keys[0]!.key;
    expect((await w.token()).given).toContain("refused");
    expect((await w.get(w.person("usr_b"))).body).toMatchObject({ state: "failed", failure: { code: "key_rejected" } });
    expect(await w.inAccount((sql) => sql.exec("SELECT state FROM github_installations WHERE holder != 'org'").toArray())).toEqual([{ state: "active" }]);
    app.key = key;
    expect((await w.token()).given).toContain(`ghs_${id}_`);
    expect((await w.get()).body.state).toBe("active");

    app.installations.get(id)!.suspended = true;
    await runInDurableObject(w.computer, (_i, state) => void state.storage.sql.exec("DELETE FROM bot_tokens"));
    expect((await w.token()).given).toContain("refused");
    expect((await w.get(w.person("usr_b"))).body.state).toBe("suspended");
    const later = await w.token();
    expect([later.given.startsWith("refused"), later.by]).toEqual([true, undefined]);
  });

  // An App is told 404 of an installation that is another's: a bot's row asked about with the organization's key would read as gone.
  it("marks an installation deleted only when its own App is told that it is gone", async () => {
    const w = await world();
    await w.mayUse(WEB.id);
    const { app, id } = await w.bound();
    await w.token();
    await runInDurableObject(w.accountObject, (instance) => instance.gitHubInstallationPermissions(`ghi_org_acme`));
    const states = () => w.inAccount((sql) => sql.exec("SELECT holder, state FROM github_installations ORDER BY holder").toArray().map((r) => r.state));
    expect(asked.filter((a) => a.what.includes(`/installations/${id}`)).every((a) => a.by === String(app.id))).toBe(true);
    expect(await states()).toEqual(["active", "active"]);
    app.installations.delete(id);
    await runInDurableObject(w.computer, (_i, state) => void state.storage.sql.exec("DELETE FROM bot_tokens"));
    expect((await w.token()).given).toContain("refused");
    expect(await states()).toEqual(["deleted", "active"]);
    expect((await w.get()).body).toMatchObject({ state: "failed", failure: { code: "removed_on_github" } });
  });

  it("binds each time as a new installation of ours, and gives no token that was asked for before a switch", async () => {
    const w = await world();
    await w.mayUse(WEB.id);
    const before = (await w.token()).given;
    const { id } = await w.bound();
    expect(revoked).toEqual([before]);
    const binding = async () => (await w.row())!.installation_id as string;
    const first = await binding();
    const own = (await w.token()).given;

    // GitHub answers a mint only after the App was removed.
    await runInDurableObject(w.computer, (_i, state) => void state.storage.sql.exec("DELETE FROM bot_tokens"));
    // Flags, since a promise cannot be shared between two objects.
    const at = { github: false, released: false };
    const until = async (when: () => boolean) => {
      while (!when()) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    instead = async (what) => {
      if (what !== `POST /app/installations/${id}/access_tokens`) return undefined;
      at.github = true;
      await until(() => at.released);
      return undefined;
    };
    const late = w.token();
    await until(() => at.github);
    instead = () => undefined;
    await w.remove();
    const app = [...apps.values()].at(-1)!;
    w.install(app, id);
    at.released = true;
    expect((await late).given).toContain("has just changed");
    expect(revoked.at(-1)).toMatch(new RegExp(`^ghs_${id}_`));
    expect(revoked.at(-1)).not.toBe(own);

    await w.bound();
    expect(await binding()).not.toBe(first);
  });

  it("revokes what the bot was handed before, also when its Computer does not hear of the switch at first", async () => {
    const w = await world();
    await w.mayUse(WEB.id);
    const before = (await w.token()).given;
    const deaf = await runInDurableObject(w.computer, (instance) => {
      const spy = vi.spyOn(Object.getPrototypeOf(instance), "gitHubIdentityChanged").mockRejectedValueOnce(new Error("Network connection lost."));
      return () => spy.mock.calls.length;
    });
    await w.bound();
    expect([deaf(), revoked]).toEqual([1, []]);
    expect((await w.token()).given).not.toBe(before);
    await w.inOrg((sql) => sql.exec("UPDATE _owed SET at = 0 WHERE key = ?", `bot-acts:${w.bot}`));
    await w.drained();
    expect(revoked).toContain(before);
  });

  it("has the bot's Computer told of a switch, also when what made it was stopped right after", async () => {
    const w = await world({ accounts: [ACME, BETA] });
    await w.mayUse(WEB.id);
    await w.mayUse(DOCS.id);
    const [before, elsewhere] = [(await w.token()).given, (await w.token("beta/docs")).given];
    const untold = () => w.inAccount((sql) => sql.exec("SELECT bot FROM github_identity_untold").toArray().map((r) => r.bot));
    const alarm = async () => {
      await w.inAccount((sql) => void sql.exec("UPDATE github_identity_untold SET due_at = '2026-01-01'"));
      await runDurableObjectAlarm(w.accountObject);
      await w.drained();
    };
    // Org is out of reach as it is bound.
    await runInDurableObject(bindings.ORGS.getByName(w.org), (o) => void vi.spyOn(Object.getPrototypeOf(o), "botActsAsAnother").mockRejectedValueOnce(new Error("Network connection lost.")));
    await w.bound([WEB], { account: 10 });
    expect([await untold(), revoked]).toEqual([[w.bot], []]);
    await alarm();
    // Only what it was handed as whom it was: the organization's still acts for it in the other account.
    expect([await untold(), revoked]).toEqual([[], [before]]);
    expect((await w.token("beta/docs")).given).toBe(elsewhere);

    // Taken away, and the Computer is not told by whoever asked.
    const own = (await w.token()).given;
    await runInDurableObject(w.accountObject, (o) => o.gitHubApps().remove(w.bot));
    expect(await untold()).toEqual([w.bot]);
    const after = (await w.token()).given;
    await alarm();
    expect([await untold(), revoked]).toEqual([[], [before, own]]);
    expect((await w.token()).given).toBe(after);
  });

  it("forgets on bind and unbind which repositories the bot reached, and when they were listed", async () => {
    const w = await world();
    const stamp = () => runInDurableObject(w.computer, (_i, state) => {
      for (const at of ["named_relisted_at", "bot_relisted_at"]) state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", `${at}:${w.bot}`, String(Date.now()));
    });
    await stamp();
    const other = { id: 102, full_name: "acme/api" };
    await w.bound([other]);
    const bound = await w.settings();
    expect(Object.keys(bound)).toHaveLength(1);
    expect(Object.values(bound)[0]).toContain("acme/api");
    expect(Object.values(bound)[0]).not.toContain("acme/web");
    await stamp();
    await w.remove();
    expect(await w.settings()).toEqual({});
    // At once the organization's again, though the last listing was a moment ago.
    await w.mayUse(WEB.id);
    expect((await w.token()).by).toBe(String(ORG_APP));
  });
});
