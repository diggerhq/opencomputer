import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { BOT_SCOPES, slackAppName } from "../src/actors/slack/bot-manifest.js";
import type { SlackDurableObject } from "../src/actors/slack/durable-object.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { slackThreadKey, conversationId, isClientKey } from "../src/actors/org/conversations.js";
import { routeComputerApi } from "../src/http/api/dispatch.js";
import { routeSlackPublic } from "../src/http/slack/webhooks.js";

/** A published bot's own Slack app (design 031 6.1): the real route, Org and Slack object; Slack's API is a fake. */

const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject>; SLACK: DurableObjectNamespace<SlackDurableObject> };
vi.setConfig({ testTimeout: 30_000 });

const TOKEN = "xoxe.xoxp-1-pasted-pasted";
const SECRETS = { client_id: "1.2", client_secret: "the-client-secret", signing_secret: "the-signing-secret" };
const MADE = { ok: true, app_id: "A0BOT", credentials: SECRETS };

const GRANT = {
  ok: true, access_token: "xoxb-the-bots-token", token_type: "bot", scope: BOT_SCOPES.join(","), bot_user_id: "UBOT", app_id: "A0BOT",
  team: { id: "T1", name: "Acme" }, authed_user: { id: "UOWNER" }, is_enterprise_install: false,
};

/** What Slack was asked, and what it answers to `apps.manifest.create`. */
let asked: { method: string; auth: string | null; body: Record<string, string>; json?: any }[] = [];
let create: () => Response | Promise<Response>;
/** What it answers to the other methods. */
let answers: Record<string, () => Response | Promise<Response>>;
const logged: string[] = [];

beforeEach(() => {
  asked = [];
  logged.length = 0;
  create = () => Response.json(MADE);
  answers = { "oauth.v2.access": () => Response.json(GRANT) };
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "slack.com") return real(request);
    const method = url.pathname.replace("/api/", "");
    const text = await request.text();
    asked.push({ method, auth: request.headers.get("authorization"), ...(text.startsWith("{") ? { body: {}, json: JSON.parse(text) } : { body: Object.fromEntries(new URLSearchParams(text)) }) });
    return method === "apps.manifest.create" ? create() : (answers[method] ?? (() => Response.json({ ok: true })))();
  });
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...a) => void logged.push(a.map(String).join(" ")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let orgs = 0;
/** An organization with a bot, published unless said, and its Slack linked unless said. */
async function world(o: { published?: boolean; slack?: boolean; name?: string } = {}) {
  const org = `org_botslack${++orgs}`;
  const person = (subject: string): Principal => ({ org, subject, kind: "key", via: "api", scopes: ["sessions:read", "sessions:write"], audiences: ["org", `member:${subject}`], admin: false, credential: { id: "key_1", expiresAt: null } });
  const call = async (method: string, path: string, body?: unknown, by = "usr_a", idem?: string): Promise<{ status: number; body: any }> => {
    const url = new URL(`https://blue.test/v1/computer${path}`);
    const identity = { kind: "user", userId: "user_1", accountId: org, organizationId: org, ocPrincipal: person(by) } as RequestIdentity;
    const request = new Request(url, { method, headers: { "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await routeComputerApi(request, env as never, identity, org, { computerApi: vi.fn() } as never, url.pathname.slice("/v1/computer".length));
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const inOrg = <T>(fn: (sql: Sql) => T) => runInDurableObject(bindings.ORGS.getByName(org), (_i, state) => fn(sqlOf(state.storage)));
  const inSlack = <T>(fn: (sql: Sql) => T) => runInDurableObject(bindings.SLACK.getByName(org), (_i, state) => fn(sqlOf(state.storage)));
  const bot = (await call("POST", "/bots", { name: o.name ?? "Releases" })).body.id as string;
  // As the route that publishes will leave it: read by the organization, open, and its own subject.
  if (o.published !== false) await inOrg((sql) => sql.exec("UPDATE session SET bot_audience = '\"org\"', subject = 'bot:' || id, opened_at = 1, audience = 'org' WHERE id = ?", bot));
  await bindings.SLACK.getByName(org).forHost();
  if (o.slack !== false) await inSlack((sql) => sql.exec("INSERT INTO settings (key, value) VALUES ('slackTeamId', 'T1'), ('slackTeamName', 'Acme')"));
  const path = `/bots/${bot}/slack`;
  return {
    org, bot, inOrg, inSlack, call,
    get: (by?: string) => call("GET", path, undefined, by),
    add: (token: unknown = TOKEN, by?: string, idem?: string) => call("POST", path, { configurationToken: token }, by, idem),
    remove: (by?: string) => call("DELETE", path, undefined, by),
  };
}
/** Slack's Allow page comes back: where the person is sent. */
async function back(state: string, answer: Record<string, string> = { code: "good" }): Promise<string> {
  const url = `https://blue.test/v1/computer/slack/apps/callback?${new URLSearchParams({ ...answer, state })}`;
  const res = await routeSlackPublic(new Request(url), env as never, createExecutionContext());
  expect(res!.status).toBe(302);
  const to = new URL(res!.headers.get("location")!);
  return to.pathname + to.search;
}
const stateOf = (installUrl: string) => new URL(installUrl).searchParams.get("state")!;
/** A bot whose app is made and waits for the click. */
async function waiting() {
  const w = await world();
  const state = stateOf((await w.add()).body.installUrl);
  return { ...w, state, page: `/computer/work/t/${w.bot}` };
}
const calls = (method: string) => asked.filter((a) => a.method === method);

const creations = () => asked.filter((a) => a.method === "apps.manifest.create");

describe("a published bot's own Slack app", () => {
  it("is made from the pasted token, with an address of its own, and waits for its owner's click", async () => {
    const w = await world();
    expect(await w.get()).toEqual({ status: 200, body: { state: "none" } });
    const made = await w.add();
    expect(made).toMatchObject({ status: 201, body: { attempt: expect.stringMatching(/^bsa_/), state: "awaiting_consent", team: { id: "T1", name: "Acme" }, app: { id: "A0BOT", name: "Releases" } } });
    const link = new URL(made.body.installUrl);
    expect([link.origin + link.pathname, link.searchParams.get("client_id"), link.searchParams.get("team")]).toEqual(["https://slack.com/oauth/v2/authorize", "1.2", "T1"]);

    const [asking] = creations();
    expect(asking!.auth).toBe(`Bearer ${TOKEN}`);
    const manifest = JSON.parse(asking!.body.manifest!);
    expect(manifest.display_information.name).toBe("Releases");
    const { request_url: events } = manifest.settings.event_subscriptions;
    expect(events).toMatch(/\/api\/managed-agents\/computer\/slack\/apps\/[\w-]+\.[\w-]+\/events$/);
    expect(manifest.settings.interactivity.request_url).toBe(events.replace(/events$/, "interactivity"));
    expect(manifest.oauth_config.redirect_urls).toEqual([link.searchParams.get("redirect_uri")]);
    expect(link.searchParams.get("scope")!.split(",")).toEqual(manifest.oauth_config.scopes.bot);
  });

  it("keeps nothing of the token, and Slack's secrets only sealed", async () => {
    const w = await world();
    await w.add(TOKEN, undefined, "k1");
    const all = (sql: Sql) =>
      JSON.stringify(sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").map((t) => sql.exec(`SELECT * FROM "${t.name}"`)));
    const kept = (await w.inSlack(all)) + (await w.inOrg(all)) + logged.join("\n");
    expect(kept).toContain("A0BOT");
    for (const secret of ["pasted-pasted", SECRETS.client_secret, SECRETS.signing_secret]) expect(kept).not.toContain(secret);
  });

  it("is made once: another request, at the same time or later, answers with the attempt that is there", async () => {
    const w = await world();
    const [a, b] = await Promise.all([w.add(), w.add()]);
    expect(a.body.attempt).toBe(b.body.attempt);
    expect((await w.add()).body).toMatchObject({ attempt: a.body.attempt, state: "awaiting_consent" });
    expect(creations()).toHaveLength(1);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["drops the connection", () => Promise.reject(new Error("Network connection lost."))],
    ["fails after it may have made it", () => Response.json({ ok: false, error: "failed_creating_app" })],
    ["answers without the app's secrets", () => Response.json({ ok: true, app_id: "A0BOT" })],
  ])("is unknown when Slack %s, and no other is made until its owner says so", async (_name, answer) => {
    const w = await world();
    create = answer;
    expect((await w.add()).body).toMatchObject({ state: "unknown" });
    create = () => Response.json(MADE);
    expect((await w.add()).body).toMatchObject({ state: "unknown" });
    expect(creations()).toHaveLength(1);
    expect((await w.remove()).status).toBe(204);
    expect((await w.add()).body).toMatchObject({ state: "awaiting_consent" });
  });

  it("is unknown when the object that asked was gone before the answer", async () => {
    const w = await world();
    await w.add();
    await w.inSlack((sql) => sql.exec("UPDATE bot_apps SET state = 'creating', app_id = NULL, client_id = NULL"));
    expect((await w.get()).body).toMatchObject({ state: "creating" });
    expect(await w.remove()).toMatchObject({ status: 409, body: { error: { reason: "creating" } } });
    await w.inSlack((sql) => sql.exec("UPDATE bot_apps SET since = since - 121000"));
    expect((await w.get()).body).toMatchObject({ state: "unknown" });
    expect((await w.add()).body).toMatchObject({ state: "unknown" });
  });

  it.each([
    ["managed_app_limit_reached", "app_limit_reached", "Acme's Slack already has ten apps"],
    ["token_expired", "token_expired", "has expired"],
    ["invalid_auth", "token_not_accepted", "Acme's Slack"],
    ["ratelimited", "rate_limited", "in a minute"],
    ["invalid_manifest", "app_not_accepted", "Releases"],
  ])("says why when Slack refuses with %s, and can be tried again", async (error, code, says) => {
    const w = await world();
    create = () => Response.json({ ok: false, error });
    const no = await w.add(TOKEN, undefined, "k1");
    expect(no.body).toMatchObject({ state: "failed", failure: { code, message: expect.stringContaining(says) } });
    expect((await w.get()).body).toEqual(no.body);
    // The same request sent again is the same attempt; a new one is another.
    expect((await w.add(TOKEN, undefined, "k1")).body).toEqual(no.body);
    create = () => Response.json(MADE);
    const again = await w.add(TOKEN, undefined, "k2");
    expect(again.body).toMatchObject({ state: "awaiting_consent" });
    expect(again.body.attempt).not.toBe(no.body.attempt);
    expect(again.body).not.toHaveProperty("failure");
  });

  it("is for a published bot in an organization with Slack, and its owner's to change", async () => {
    const own = await world({ published: false });
    for (const r of [await own.get(), await own.add(), await own.remove()]) expect(r).toMatchObject({ status: 409, body: { error: { reason: "not_published" } } });
    const none = await world({ slack: false });
    expect(await none.add()).toMatchObject({ status: 409, body: { error: { reason: "slack_not_connected" } } });
    const w = await world();
    expect(await w.add(TOKEN, "usr_b")).toMatchObject({ status: 403, body: { error: { reason: "owner_only" } } });
    expect(creations()).toHaveLength(0);
    await w.add();
    expect(await w.remove("usr_b")).toMatchObject({ status: 403 });
    const seen = (await w.get("usr_b")).body;
    expect(seen).toMatchObject({ state: "awaiting_consent" });
    expect(seen).not.toHaveProperty("installUrl");
  });

  it.each([["xoxe-1-refresh"], ["xoxb-bot"], [""], [7]])("refuses %j as a token before Slack hears of it, without repeating it", async (token) => {
    const w = await world();
    const r = await w.add(token);
    expect(r).toMatchObject({ status: 400, body: { error: { field: "configurationToken" } } });
    // The message alone: a request id is random and may hold a "7".
    if (token) expect(r.body.error.message).not.toContain(String(token));
    expect(asked).toHaveLength(0);
  });
});

describe("the install of a bot's own Slack app", () => {
  it("takes Slack's answer for the organization's workspace, and keeps the bot's token sealed", async () => {
    const w = await waiting();
    expect(await back(w.state)).toBe(`${w.page}?slack=connected`);
    expect(calls("oauth.v2.access")[0]!.body).toMatchObject({ code: "good", client_id: "1.2", client_secret: SECRETS.client_secret, redirect_uri: expect.stringMatching(/\/computer\/slack\/apps\/callback$/) });
    const { body } = await w.get();
    expect(body).toMatchObject({ state: "active", team: { id: "T1", name: "Acme" }, app: { id: "A0BOT", url: expect.stringContaining("A0BOT") } });
    expect(body).not.toHaveProperty("installUrl");
    const row = JSON.stringify(await w.inSlack((sql) => sql.exec("SELECT * FROM bot_apps")));
    expect(row).toContain("UBOT");
    expect(row + JSON.stringify(body) + logged.join("\n")).not.toContain("xoxb-the-bots-token");
  });

  it("refuses another workspace: the app is taken out of it, and a new token is asked for", async () => {
    const w = await waiting();
    answers["oauth.v2.access"] = () => Response.json({ ...GRANT, team: { id: "T2", name: "Elsewhere" } });
    expect(await back(w.state)).toBe(`${w.page}?slack=error`);
    expect(calls("apps.uninstall")).toEqual([expect.objectContaining({ auth: "Bearer xoxb-the-bots-token" })]);
    expect((await w.get()).body).toMatchObject({ state: "failed", failure: { code: "other_workspace", message: expect.stringContaining("Acme") } });
    expect((await w.add()).body).toMatchObject({ state: "awaiting_consent" });
  });

  it.each<[string, Record<string, string>, object, string]>([
    ["nobody allowed it", { error: "access_denied" }, {}, "not_allowed"],
    ["it is for a whole enterprise", { code: "c" }, { is_enterprise_install: true, team: null }, "whole_enterprise"],
    ["a permission was left out", { code: "c" }, { scope: "chat:write" }, "permissions_missing"],
    ["the code is spent", { code: "c" }, { ok: false, error: "invalid_code" }, "not_completed"],
    ["another app answers", { code: "c" }, { app_id: "A0OTHER" }, "not_completed"],
  ])("still waits, and says why, when %s", async (_why, answer, grant, code) => {
    const w = await waiting();
    answers["oauth.v2.access"] = () => Response.json({ ...GRANT, ...grant });
    expect(await back(w.state, answer)).toBe(`${w.page}?slack=error`);
    expect((await w.get()).body).toMatchObject({ state: "awaiting_consent", failure: { code }, installUrl: expect.any(String) });
    answers["oauth.v2.access"] = () => Response.json(GRANT);
    expect(await back(w.state)).toBe(`${w.page}?slack=connected`);
    expect((await w.get()).body).not.toHaveProperty("failure");
    // One that is in Slack stays so, whatever a later return says.
    await back(w.state, { error: "access_denied" });
    expect((await w.get()).body).toMatchObject({ state: "active" });
  });

  it("waits for an admin when Slack says so", async () => {
    const w = await waiting();
    await back(w.state, { error: "app_approval_required" });
    expect((await w.get()).body).toMatchObject({ state: "awaiting_approval", installUrl: expect.any(String) });
  });

  it("takes no return it did not ask for, nor one of an attempt that is gone", async () => {
    const w = await waiting();
    const none = "/?slack=error&reason=invalid_state";
    expect(await back("made-up")).toBe(none);
    expect(await back(`${w.state.slice(0, -2)}xx`)).toBe(none);
    await w.remove();
    expect(await back(w.state)).toBe(none);
    expect(calls("oauth.v2.access")).toHaveLength(0);
  });

  it("is taken out of Slack when its owner removes it, and is still there while Slack has not done so", async () => {
    const w = await waiting();
    await back(w.state);
    answers["apps.uninstall"] = () => Promise.reject(new Error("Network connection lost."));
    expect(await w.remove()).toMatchObject({ status: 409, body: { error: { reason: "slack_unavailable" } } });
    expect((await w.get()).body).toMatchObject({ state: "active" });
    answers["apps.uninstall"] = () => Response.json({ ok: true });
    expect((await w.remove()).status).toBe(204);
    expect(calls("apps.uninstall").at(-1)).toMatchObject({ auth: "Bearer xoxb-the-bots-token", body: { client_id: "1.2", client_secret: SECRETS.client_secret } });
    expect((await w.get()).body).toEqual({ state: "none" });
  });
});

const sign = async (raw: string, secret: string, at: number): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${at}:${raw}`)));
  return `v0=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
};
let events = 0;
const mention = (o: { ts?: string; thread?: string; event?: object; envelope?: object } = {}) => ({
  type: "event_callback", event_id: `Ev${++events}`, api_app_id: "A0BOT", team_id: "T1", ...o.envelope,
  event: { type: "app_mention", user: "UASKS", text: "<@UBOT> what shipped?", channel: "C1", channel_type: "channel", ts: o.ts ?? "100.1", ...(o.thread ? { thread_ts: o.thread } : {}), ...o.event },
});
/** A bot whose app is in Slack; `hear` is Slack sending its address something, and all that follows from it. */
async function installed(o: { at?: Awaited<ReturnType<typeof world>>; app?: string; signing?: string; user?: string; token?: string } = {}) {
  const { app = "A0BOT", signing = SECRETS.signing_secret, user = "UBOT", token = GRANT.access_token } = o;
  const w = o.at ?? (await world());
  create = () => Response.json({ ok: true, app_id: app, credentials: { ...SECRETS, signing_secret: signing } });
  answers["oauth.v2.access"] = () => Response.json({ ...GRANT, app_id: app, bot_user_id: user, access_token: token });
  const state = stateOf((await w.add()).body.installUrl);
  const address = JSON.parse(creations().at(-1)!.body.manifest!).settings.event_subscriptions.request_url as string;
  await back(state);
  const send = async (raw: string, how: { secret?: string; to?: string; path?: "events" | "interactivity"; age?: number } = {}) => {
    const at = Math.floor(Date.now() / 1000) - (how.age ?? 0);
    const url = (how.to ?? address).replace(/^.*\/api\/managed-agents/, "https://blue.test/v1/webhooks").replace(/events$/, how.path ?? "events");
    const context = createExecutionContext();
    const res = await routeSlackPublic(new Request(url, { method: "POST", body: raw, headers: { "x-slack-request-timestamp": String(at), "x-slack-signature": await sign(raw, how.secret ?? signing, at) } }), env as never, context);
    await waitOnExecutionContext(context);
    return res!;
  };
  /** What the app says, once what it owes is done. */
  const settled = () => vi.waitFor(async () => expect(await w.inSlack((sql) => sql.exec("SELECT 1 FROM _owed WHERE call LIKE 'bot%'"))).toHaveLength(0), { timeout: 10_000 });
  return { ...w, state, address, send, settled, hear: async (body: object, how?: Parameters<typeof send>[1]) => { const res = await send(JSON.stringify(body), how); await settled(); return res; } };
}
const posts = () => calls("chat.postMessage").map((a) => ({ auth: a.auth, ...a.json }));

describe("what a bot's own app hears", () => {
  it("reaches its bot, which says in the thread that it cannot reply in Slack yet, once for a message", async () => {
    const b = await installed();
    expect((await b.hear(mention({ ts: "100.2", thread: "100.1" }))).status).toBe(200);
    expect(posts()).toEqual([expect.objectContaining({ auth: "Bearer xoxb-the-bots-token", channel: "C1", thread_ts: "100.1", text: expect.stringContaining(`/computer/work/t/${b.bot}`) })]);
    // The same message as Slack's other event for a mention.
    await b.hear(mention({ ts: "100.2", thread: "100.1", event: { type: "message" } }));
    expect(posts()).toHaveLength(1);
    await b.hear(mention({ ts: "100.3", thread: "100.1" }));
    await b.hear(mention({ ts: "200.1", event: { type: "message", channel: "D1", channel_type: "im", text: "hello" } }));
    expect(posts().slice(1)).toMatchObject([{ channel: "C1", thread_ts: "100.1" }, { channel: "D1", thread_ts: "200.1" }]);
  });

  it("two bots in one thread each hear their own, and neither opens with the other's secret", async () => {
    const one = await installed();
    const bot = (await one.call("POST", "/bots", { name: "Second" })).body.id as string;
    await one.inOrg((sql) => sql.exec("UPDATE session SET bot_audience = '\"org\"', subject = 'bot:' || id, opened_at = 1, audience = 'org' WHERE id = ?", bot));
    const path = `/bots/${bot}/slack`;
    const two = await installed({ at: { ...one, bot, add: () => one.call("POST", path, { configurationToken: TOKEN }) }, app: "A0TWO", signing: "another-signing-secret", user: "UTWO", token: "xoxb-the-second" });
    const text = "<@UBOT> and <@UTWO>, hello";
    await one.hear(mention({ event: { text } }));
    await two.hear(mention({ event: { text }, envelope: { api_app_id: "A0TWO" } }));
    expect(posts().map((p) => p.auth)).toEqual(["Bearer xoxb-the-bots-token", "Bearer xoxb-the-second"]);
    expect((await two.hear(mention({ ts: "100.9" }), { secret: SECRETS.signing_secret })).status).toBe(401);
    // One bot's signed event at its own address, but of the other's app.
    await one.hear(mention({ ts: "100.8", envelope: { api_app_id: "A0TWO" } }));
    expect(posts()).toHaveLength(2);
  });

  it.each<[string, object]>([
    ["another workspace's", { envelope: { team_id: "T2" } }],
    ["a bot's", { event: { bot_id: "B1" } }],
    ["what nobody said to it", { event: { type: "message", text: "lunch?" } }],
  ])("answers nothing to %s message", async (_whose, o) => {
    const b = await installed();
    expect((await b.hear(mention(o))).status).toBe(200);
    expect(posts()).toHaveLength(0);
  });

  it("answers nothing once the organization's Slack is another workspace", async () => {
    const b = await installed();
    await b.inSlack((sql) => sql.exec("UPDATE settings SET value = 'T9' WHERE key = 'slackTeamId'"));
    await b.hear(mention());
    expect(posts()).toHaveLength(0);
  });

  it("refuses a wrong or old signature, a made-up address and one whose app was taken out", async () => {
    const b = await installed();
    expect((await b.hear(mention(), { secret: "guessed" })).status).toBe(401);
    expect((await b.hear(mention(), { age: 600 })).status).toBe(401);
    expect((await b.hear(mention(), { to: b.address.replace(/apps\/[^/]+/, "apps/made.up") })).status).toBe(404);
    await b.remove();
    expect((await b.hear(mention())).status).toBe(404);
    expect(posts()).toHaveLength(0);
  });

  it("answers Slack's check of the address while the app is being made, before its secret is known", async () => {
    const w = await world();
    let answered: unknown;
    create = async () => {
      const url = (JSON.parse(creations().at(-1)!.body.manifest!).settings.event_subscriptions.request_url as string).replace(/^.*\/api\/managed-agents/, "https://blue.test/v1/webhooks");
      const body = JSON.stringify({ type: "url_verification", challenge: "c-1" });
      answered = await (await routeSlackPublic(new Request(url, { method: "POST", body }), env as never, createExecutionContext()))!.json();
      return Response.json(MADE);
    };
    expect((await w.add()).body).toMatchObject({ state: "awaiting_consent" });
    expect(answered).toEqual({ challenge: "c-1" });
  });

  it("is no longer in Slack when someone removes it there, and can be added again", async () => {
    const b = await installed();
    const removed = mention({ event: { type: "app_uninstalled" } });
    // An old event, of an install before this one: its token still works.
    await b.hear(removed);
    expect((await b.get()).body).toMatchObject({ state: "active" });
    answers["auth.test"] = () => Response.json({ ok: false, error: "account_inactive" });
    await b.hear(removed);
    expect((await b.get()).body).toMatchObject({ state: "failed", failure: { code: "removed_from_slack" }, installUrl: expect.any(String) });
    expect(await back(b.state)).toContain("slack=connected");
    expect((await b.get()).body).toMatchObject({ state: "active" });
  });

  it("takes an interaction only signed by its own app, and has nothing to do for it yet", async () => {
    const b = await installed();
    const raw = `payload=${encodeURIComponent(JSON.stringify({ type: "block_actions", api_app_id: "A0BOT", team: { id: "T1" }, user: { id: "UASKS" } }))}`;
    expect((await b.send(raw, { path: "interactivity" })).status).toBe(200);
    expect((await b.send(raw, { path: "interactivity", secret: "guessed" })).status).toBe(401);
  });
});

it("a Slack thread is one conversation for each bot, under a key no client can choose", () => {
  const key = slackThreadKey({ team: "T1", channel: "C1", thread: "100.1" });
  expect(key).toBe("slack:T1:C1:100.1");
  expect(isClientKey(key)).toBe(false);
  expect(conversationId("cs_0000000000000b01", key)).not.toBe(conversationId("cs_0000000000000b02", key));
});

it("a bot's name is cut to what Slack takes", () => {
  expect(slackAppName("  Release \n notes ")).toBe("Release notes");
  const long = slackAppName(`${"a".repeat(33)}😀 and more`);
  expect([long.length <= 35, long]).toEqual([true, `${"a".repeat(33)}…`]);
});
