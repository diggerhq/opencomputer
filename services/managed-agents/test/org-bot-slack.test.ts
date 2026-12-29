import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { slackAppName } from "../src/actors/slack/bot-manifest.js";
import type { SlackDurableObject } from "../src/actors/slack/durable-object.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { routeComputerApi } from "../src/http/api/dispatch.js";

/** A published bot's own Slack app (design 031 6.1): the real route, Org and Slack object; Slack's API is a fake. */

const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject>; SLACK: DurableObjectNamespace<SlackDurableObject> };
vi.setConfig({ testTimeout: 30_000 });

const TOKEN = "xoxe.xoxp-1-pasted-pasted";
const SECRETS = { client_id: "1.2", client_secret: "the-client-secret", signing_secret: "the-signing-secret" };
const MADE = { ok: true, app_id: "A0BOT", credentials: SECRETS };

/** What Slack was asked, and what it answers to `apps.manifest.create`. */
let asked: { method: string; auth: string | null; body: Record<string, string> }[] = [];
let create: () => Response | Promise<Response>;
const logged: string[] = [];

beforeEach(() => {
  asked = [];
  logged.length = 0;
  create = () => Response.json(MADE);
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "slack.com") return real(request);
    const method = url.pathname.replace("/api/", "");
    asked.push({ method, auth: request.headers.get("authorization"), body: Object.fromEntries(new URLSearchParams(await request.text())) });
    return method === "apps.manifest.create" ? create() : Response.json({ ok: true });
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
    org, bot, inOrg, inSlack,
    get: (by?: string) => call("GET", path, undefined, by),
    add: (token: unknown = TOKEN, by?: string, idem?: string) => call("POST", path, { configurationToken: token }, by, idem),
    remove: (by?: string) => call("DELETE", path, undefined, by),
  };
}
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

it("a bot's name is cut to what Slack takes", () => {
  expect(slackAppName("  Release \n notes ")).toBe("Release notes");
  const long = slackAppName(`${"a".repeat(33)}😀 and more`);
  expect([long.length <= 35, long]).toEqual([true, `${"a".repeat(33)}…`]);
});
