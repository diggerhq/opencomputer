import { beforeEach, describe, expect, it } from "vitest";

import { SECRET_VIEW, buttonId, decodeButtonId, parseSecretCommand, type SubmittedView } from "../src/actors/computer/held-for-org/secrets/secrets.js";
import { SecretsStore } from "../src/actors/computer/held-for-org/secrets/secrets-store.js";
import type { Principal } from "../src/auth/principal.js";
import type { ApiRequest } from "../src/actors/computer/contract.js";
import { credentialHint, parseVariableCommand } from "../src/actors/computer/held-for-org/secrets/variables.js";
import { secretNameProblem } from "../src/actors/computer/held-for-org/secrets/secrets.js";
import type { SlackResult } from "../src/slack-api/web-api.js";
import { LOOKUP_FAILED_TEXT, ThreadAccess, driversCommandText } from "../src/slack-api/threads.js";
import { sqlStorage } from "./fixtures/computer-sql.js";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const SESSION = { key: "T1:C1:100.1", ownerId: "U_OWNER", channelId: "C1", threadTs: "100.1" };
/** A published bot's thread: it has an owner, and no secrets. */
const BOTS = { key: "T1:C3:500.1", ownerId: "U_OWNER", channelId: "C3", threadTs: "500.1" };
const OWNERLESS = { key: "T1:C2:400.1", channelId: "C2", threadTs: "400.1" };

let calls: Array<{ method: string; body: Record<string, unknown> }>;
let pushes: Array<{ key?: string; owner?: string }>;
let woken: Array<{ key: string; userId: string; text: string }>;
let guests: Set<string>;
let s: SecretsStore;
/** Who may write to SESSION (work 112); undefined: everyone. */
let drivers: string[] | undefined;
/** Slack users' linked members, and the admins Org holds. */
let links: Record<string, string>;
let admins: Set<string>;

beforeEach(() => {
  calls = [];
  pushes = [];
  woken = [];
  drivers = undefined;
  links = {};
  admins = new Set();
  guests = new Set(["U_GUEST", "U_EXTERNAL"]);
  const slack = async (method: string, body: Record<string, unknown>): Promise<SlackResult> => {
    calls.push({ method, body });
    if (method === "users.info") {
      const user = String(body.user);
      if (user === "U_DOWN") return { ok: false, error: "ratelimited" };
      if (user === "U_EXTERNAL") return { ok: true, user: { team_id: "T_OTHER" } };
      return { ok: true, user: { team_id: "T1", is_restricted: guests.has(user) } };
    }
    return { ok: true, ts: "200.1" };
  };
  // The Durable Object's one lookup of a person (threads.ts).
  const people = new ThreadAccess(slack, "T1");
  s = new SecretsStore({
    sql: sqlStorage(),
    encryptionKey: () => KEY,
    member: (userId) => people.member(userId),
    instructs: async (_key, userId) => !drivers || drivers.includes(userId),
    slack,
    publishedBot: (key) => key === BOTS.key,
    session: (key) => (key === SESSION.key ? SESSION : key === OWNERLESS.key ? OWNERLESS : key === BOTS.key ? BOTS : undefined),
    push: async (which) => void pushes.push(which),
    linkOfSlack: (userId) => links[userId],
    isAdmin: async (member) => admins.has(member),
    name: async (slackUserId) => `Name of ${slackUserId}`,
    wake: async (session, userId, text) => void woken.push({ key: session.key, userId, text }),
  });
});

const last = (method: string) => calls.filter((c) => c.method === method).at(-1)?.body;
const inSession = (userId: string) => ({ userId, channelId: "C1", threadTs: "100.1", session: { key: SESSION.key, ownerId: SESSION.ownerId } });
function submission(name: string, value: string, scope: string, meta: Record<string, string> = { k: SESSION.key, ch: "C1", th: "100.1" }): SubmittedView {
  return {
    callback_id: SECRET_VIEW,
    private_metadata: JSON.stringify(meta),
    state: {
      values: {
        name: { v: { value: name } },
        value: { v: { value } },
        scope: { v: { selected_option: { value: scope } } },
        opts: { v: { selected_options: [] } },
      },
    },
  };
}
async function submit(view: SubmittedView, userId: string) {
  const r = await s.submit(view, userId);
  await r.after?.();
  return r;
}

describe("computer session secrets (ported from dash-cal)", () => {
  it("!secret NAME answers with a private button for this session, and nothing else", async () => {
    await s.command(parseSecretCommand("!secret MONID_API_KEY")!, inSession("U_OWNER"));
    const eph = last("chat.postEphemeral")!;
    expect(eph).toMatchObject({ channel: "C1", user: "U_OWNER", thread_ts: "100.1" });
    const button = (eph.blocks as Array<{ elements?: Array<{ action_id: string }> }>)[1]!.elements![0]!.action_id;
    expect(decodeButtonId(button)).toEqual({ k: SESSION.key, n: "MONID_API_KEY" });
    expect(calls.filter((c) => c.method === "chat.postMessage")).toEqual([]);
  });

  it("the button opens a modal; the workspace scope for full members, not guests or other organizations", async () => {
    const id = buttonId({ k: SESSION.key, n: "API" });
    await s.open(id, "trig", { userId: "U_GUEST", channelId: "C1" });
    const view = last("views.open") as { trigger_id: string; view: { blocks: Array<{ block_id?: string; element?: { options?: Array<{ value: string }> } }> } };
    expect(view.trigger_id).toBe("trig");
    expect(view.view.blocks.find((b) => b.block_id === "scope")!.element!.options!.map((o) => o.value)).toEqual(["session", "user"]);
    await s.open(id, "trig2", { userId: "U_OWNER", channelId: "C1" });
    const member = last("views.open") as typeof view;
    expect(member.view.blocks.find((b) => b.block_id === "scope")!.element!.options!.map((o) => o.value)).toEqual(["session", "user", "workspace"]);
  });

  it("keeps nothing on a published bot's thread, and asks no one for it (design 031 3.2)", async () => {
    const said = "Only a published bot's owner gives it secrets, in what the bot can use.";
    await expect(s.request(BOTS.key, { name: "API", reason: "to call it" })).rejects.toThrow(said);
    expect((await submit(submission("API", "bot-value", "session", { k: BOTS.key, ch: "C3", th: "500.1" }), "U_OWNER")).errors).toEqual({ scope: said });
    // `!var`, which stores with no form.
    const inBots = { userId: "U_OWNER", channelId: "C3", threadTs: "500.1", session: { key: BOTS.key, ownerId: "U_OWNER" } };
    await s.variableCommand(parseVariableCommand("!var REGION=eu")!, inBots, "!var REGION=eu");
    expect(JSON.stringify(calls.at(-1)!.body)).toContain(said);
    expect(await s.forSession(BOTS.key, undefined)).toEqual([]);
    expect(pushes).toEqual([]);
  });

  it("stores each scope, gives a session the narrowest, and pushes to who it applies to", async () => {
    expect((await submit(submission("API", "ws-value-1", "workspace"), "U_MEMBER")).errors).toBeUndefined();
    expect(pushes.at(-1)).toEqual({});
    await submit(submission("API", "mine-value", "user"), "U_OWNER");
    expect(pushes.at(-1)).toEqual({ owner: "U_OWNER" });
    await submit(submission("API", "sess-value", "session"), "U_OTHER");
    expect(pushes.at(-1)).toEqual({ key: SESSION.key });
    await submit(submission("ONLY_WS", "ws-only-1", "workspace"), "U_MEMBER");

    expect(await s.forSession(SESSION.key, "U_OWNER")).toEqual([
      { name: "API", value: "sess-value", scope: "session" },
      { name: "ONLY_WS", value: "ws-only-1", scope: "workspace" },
    ]);
    expect(await s.forSession("T1:C1:999.9", "U_OWNER")).toContainEqual({ name: "API", value: "mine-value", scope: "user" });
    expect(await s.forSession("T1:C1:999.9", "U_SOMEONE")).toContainEqual({ name: "API", value: "ws-value-1", scope: "workspace" });
    // A scheduled run (design 027 5.6) gets its schedule's thread's too, before its owner's; its own still win.
    expect(await s.forSession("cs_run", "U_OWNER", SESSION.key)).toContainEqual({ name: "API", value: "sess-value", scope: "session" });
    await submit(submission("API", "run-value", "session", { k: OWNERLESS.key, ch: "C2", th: "400.1" }), "U_OTHER");
    expect(await s.forSession(OWNERLESS.key, "U_OWNER", SESSION.key)).toContainEqual({ name: "API", value: "run-value", scope: "session" });
    // The thread hears who set what, never the value.
    const notes = calls.filter((c) => c.method === "chat.postMessage").map((c) => String(c.body.text));
    expect(notes.join("\n")).not.toMatch(/value/);
  });

  it("refuses the workspace scope to guests and other organizations, and a session scope with no session", async () => {
    expect((await s.submit(submission("X", "v", "workspace"), "U_GUEST")).errors).toHaveProperty("scope");
    expect((await s.submit(submission("X", "v", "workspace"), "U_EXTERNAL")).errors).toHaveProperty("scope");
    expect((await s.submit(submission("X", "v", "session", { ch: "C1" }), "U_OWNER")).errors).toHaveProperty("scope");
    expect(await s.forSession(SESSION.key, "U_OWNER")).toEqual([]);
  });

  it("!secret lists names only; a guest cannot remove workspace secrets, a member can", async () => {
    await submit(submission("SHARED", "shared-value", "workspace"), "U_MEMBER");
    await submit(submission("MINE", "mine-value", "user"), "U_OWNER");
    await s.command({ kind: "list" }, inSession("U_OWNER"));
    const listing = String(last("chat.postEphemeral")!.text);
    expect(listing).toMatch(/SHARED/);
    expect(listing).toMatch(/MINE/);
    expect(listing).not.toMatch(/shared-value|mine-value/);

    await s.command({ kind: "rm", name: "SHARED" }, inSession("U_GUEST"));
    expect(String(last("chat.postEphemeral")!.text)).toMatch(/only full members/);
    await s.command({ kind: "rm", name: "SHARED" }, inSession("U_OWNER"));
    expect(String(last("chat.postEphemeral")!.text)).toMatch(/Removed/);
    expect((await s.forSession(SESSION.key, "U_OWNER")).map((x) => x.name)).toEqual(["MINE"]);
  });

  it("request_secret posts a button in the thread; setting it updates that message and wakes the session", async () => {
    await s.request(SESSION.key, { name: "GCP_SA", reason: "deploy to staging", file: true });
    const req = last("chat.postMessage")!;
    expect(req).toMatchObject({ channel: "C1", thread_ts: "100.1" });
    await submit(submission("GCP_SA", "{}", "session", { k: SESSION.key, ch: "C1", th: "100.1", rq: "300.1" }), "U_OWNER");
    expect(last("chat.update")).toMatchObject({ channel: "C1", ts: "300.1", blocks: [] });
    expect(woken).toEqual([{ key: SESSION.key, userId: "U_OWNER", text: expect.stringMatching(/^Secret \$GCP_SA is set/) }]);
    await expect(s.request(SESSION.key, { name: "PATH", reason: "x" })).rejects.toThrow(/reserved/);
  });

  it("a session with no Slack owner (started off Slack, owner not linked) still asks in its thread and is woken", async () => {
    await s.request(OWNERLESS.key, { name: "KERNEL_API_KEY", reason: "stealth browser" });
    expect(last("chat.postMessage")).toMatchObject({ channel: "C2", thread_ts: "400.1" });
    await submit(submission("KERNEL_API_KEY", "k", "session", { k: OWNERLESS.key, ch: "C2", th: "400.1", rq: "500.1" }), "U_OWNER");
    expect(last("chat.update")).toMatchObject({ channel: "C2", ts: "500.1", blocks: [] });
    expect(woken).toEqual([{ key: OWNERLESS.key, userId: "U_OWNER", text: expect.stringMatching(/^Secret \$KERNEL_API_KEY is set/) }]);
  });

  it("from a session's thread the modal needs someone who can drive it; a failed lookup says try again (work 112)", async () => {
    drivers = ["U_OWNER"];
    expect(await s.submit(submission("TOKEN", "v", "user"), "U_MEMBER")).toEqual({ errors: { scope: driversCommandText("secret") } });
    expect((await s.submit(submission("TOKEN", "v", "user"), "U_OWNER")).errors).toBeUndefined();
    // Outside a session the person's own rules: a member sets an organization secret.
    expect((await s.submit(submission("ORG", "v", "workspace", { ch: "C1" }), "U_MEMBER")).errors).toBeUndefined();
    expect(await s.submit(submission("ORG", "v", "workspace", { ch: "C1" }), "U_DOWN")).toEqual({ errors: { scope: LOOKUP_FAILED_TEXT } });
  });
});


describe("computer session variables (!var)", () => {
  const say = async (text: string, ctx = inSession("U_OWNER")) => {
    await s.variableCommand(parseVariableCommand(text)!, ctx, text);
    return String(last("chat.postEphemeral")!.text);
  };

  it("sets a variable flagged for the runner, shows its value and pushes it; organization scope for full members only", async () => {
    expect(await say("!var ORG_NAME acme-public-org org", inSession("U_GUEST"))).toMatch(/Only full members/);
    expect(pushes).toEqual([]);
    expect(await say("!var ORG_NAME acme-public-org org")).toMatch(/Set `ORG_NAME` = `acme-public-org`/);
    expect(pushes.at(-1)).toEqual({});
    expect(await s.forSession(SESSION.key, "U_OWNER")).toEqual([{ name: "ORG_NAME", value: "acme-public-org", scope: "workspace", variable: true }]);
    await say("!var REGION=eu-west-1");
    expect(pushes.at(-1)).toEqual({ key: SESSION.key });
    const listing = await say("!vars");
    expect(listing).toMatch(/REGION` = `eu-west-1` · this session/);
    expect(listing).toMatch(/ORG_NAME` = `acme-public-org` · the organization/);
  });

  it("never replaces or shows a secret; a secret may replace a variable; !secret and !var each see their own", async () => {
    await submit(submission("API_KEY", "sk-secret-123", "session"), "U_OWNER");
    expect(await say("!var API_KEY plain")).toMatch(/is a secret/);
    expect(JSON.stringify(calls)).not.toMatch(/sk-secret-123/);
    expect((await s.forSession(SESSION.key, "U_OWNER"))[0]).toEqual({ name: "API_KEY", value: "sk-secret-123", scope: "session" });

    await say("!var HOST db.internal");
    expect(await say("!vars")).not.toMatch(/API_KEY/);
    await s.command({ kind: "list" }, inSession("U_OWNER"));
    expect(String(last("chat.postEphemeral")!.text)).not.toMatch(/HOST/);
    await s.command({ kind: "rm", name: "HOST" }, inSession("U_OWNER"));
    expect(String(last("chat.postEphemeral")!.text)).not.toMatch(/Removed/);

    await submit(submission("HOST", "now-a-secret", "session"), "U_OWNER");
    expect((await s.forSession(SESSION.key, "U_OWNER")).find((x) => x.name === "HOST")).toEqual({ name: "HOST", value: "now-a-secret", scope: "session" });
  });

  it("asks before keeping a credential-looking variable; \"Set it anyway\" sets it, checks and all", async () => {
    expect(await say("!var DEPLOY_TOKEN abc123")).toMatch(/Not set: the name `DEPLOY_TOKEN` sounds like a credential/);
    const button = (last("chat.postEphemeral")!.blocks as Array<{ elements?: Array<{ action_id: string; value: string }> }>).flatMap((b) => b.elements ?? [])[0]!;
    expect(button).toMatchObject({ action_id: `v:${SESSION.key}`, value: "!var DEPLOY_TOKEN abc123" });
    expect(pushes).toEqual([]);
    const answers: string[] = [];
    await s.confirmVariable(button.value, inSession("U_OWNER"), async (t) => void answers.push(t));
    expect(answers.at(-1)).toMatch(/Set `DEPLOY_TOKEN` = `abc123` for this session/);
    expect(await s.forSession(SESSION.key, "U_OWNER")).toEqual([{ name: "DEPLOY_TOKEN", value: "abc123", scope: "session", variable: true }]);
    await s.confirmVariable("!var ORG_NAME x org", inSession("U_GUEST"), async (t) => void answers.push(t));
    expect(answers.at(-1)).toMatch(/Only full members/);
  });

  it("flags credential-looking names and values, not ordinary ones", () => {
    for (const n of ["DEPLOY_TOKEN", "STRIPE_KEY", "db_password", "SENTRY_DSN"]) expect(credentialHint(n, "x")).toMatch(/sounds like a credential/);
    for (const v of ["sk_live_abcdefghijkl", `ghp_${"a".repeat(36)}`, "xoxb-1234-5678-abcdef", "AKIAABCDEFGHIJKLMNOP", "postgres://me:hunter2@db/x"])
      expect(credentialHint("X", v)).toMatch(/looks like/);
    for (const [n, v] of [["ORG_NAME", "acme"], ["MONKEY", "x"], ["URL", "https://a.example/x?y=1"], ["RUN_ID", "123e4567-e89b-12d3-a456-426614174000"]])
      expect(credentialHint(n!, v!)).toBeUndefined();
  });

  it("refuses names that redirect traffic or run code, in any case", () => {
    for (const n of ["HTTPS_PROXY", "https_proxy", "PROMPT_COMMAND", "PYTHONSTARTUP", "NODE_EXTRA_CA_CERTS"]) expect(secretNameProblem(n)).toMatch(/reserved/);
  });

  it("marks a variable overridden by a narrower secret, and removes one", async () => {
    await say("!var ENDPOINT https://api.example.com me");
    await submit(submission("ENDPOINT", "secret-endpoint", "session"), "U_OWNER");
    expect(await say("!vars")).toMatch(/ENDPOINT` = `https:\/\/api.example.com` · just you · overridden/);
    expect(await say("!var rm ENDPOINT")).toMatch(/No variable/);
    expect(await say("!var rm ENDPOINT me")).toMatch(/Removed `ENDPOINT`/);
    expect(pushes.at(-1)).toEqual({ owner: "U_OWNER" });
  });
});

describe("!var parsing", () => {
  it("parses set, list, rm and scopes, and refuses reserved names and empty values", () => {
    expect(parseVariableCommand("!secret X")).toBeNull();
    expect(parseVariableCommand("!vars")).toEqual({ kind: "list" });
    expect(parseVariableCommand("!var A b c org")).toEqual({ kind: "set", name: "A", value: "b c", scope: "workspace" });
    expect(parseVariableCommand("!var A `just me`")).toEqual({ kind: "set", name: "A", value: "just me" });
    expect(parseVariableCommand("!var rm A me")).toEqual({ kind: "rm", name: "A", scope: "user" });
    expect(parseVariableCommand("!var PATH /x")).toMatchObject({ kind: "bad" });
    expect(parseVariableCommand("!var A")).toMatchObject({ kind: "bad" });
  });
});

describe("!secret parsing", () => {
  it("parses set, list, rm with the organization scope, and refuses reserved names", () => {
    expect(parseSecretCommand("!secret")).toEqual({ kind: "list" });
    expect(parseSecretCommand("!secret API_KEY file")).toEqual({ kind: "set", name: "API_KEY", file: true });
    expect(parseSecretCommand("!secret rm API_KEY org")).toEqual({ kind: "rm", name: "API_KEY", scope: "workspace" });
    expect(parseSecretCommand("!secret rm API_KEY me")).toEqual({ kind: "rm", name: "API_KEY", scope: "user" });
    expect(parseSecretCommand("!secret ANTHROPIC_API_KEY")).toMatchObject({ kind: "bad" });
    expect(parseSecretCommand("hello")).toBeNull();
  });

  it("seals values bound to their scope, owner and name", async () => {
    const { sealSecret, openSecret } = await import("../src/actors/computer/held-for-org/secrets/secrets.js");
    const sealed = await sealSecret("v", KEY, "user", "U1", "A");
    expect(await openSecret(sealed, KEY, "user", "U1", "A")).toBe("v");
    await expect(openSecret(sealed, KEY, "user", "U2", "A")).rejects.toThrow();
  });
});

describe("organization secrets over the Computer API (work 095 v1)", () => {
  const as = (subject: string, via: Principal["via"] = "dashboard"): ApiRequest => ({
    principal: { org: "org_1", subject, kind: "member", via, scopes: [], audiences: ["org", `member:${subject}`], admin: false, credential: { id: "ck_1", expiresAt: null } },
    name: "Owner",
    email: null,
    client: null,
    requestId: "req_1",
  });
  const MEMBER = as("usr_01jabcdefghjkmnpqrstvwxyz0");
  const VALUE = "sk-live-do-not-show";

  it("sets a sealed session-only secret through the API without returning the value", async () => {
    const reply = await s.api(MEMBER, { op: "secrets.session.put", sessionId: "cs_test", name: "TOKEN", body: { value: "private-value", file: true } }, SESSION.key);
    expect(reply).toEqual({ status: 204 });
    expect(pushes.at(-1)).toEqual({ key: SESSION.key });
    expect(await s.forSession(SESSION.key, SESSION.ownerId)).toContainEqual({ name: "TOKEN", value: "private-value", file: true, scope: "session" });
    expect(await s.forSession("other-session", SESSION.ownerId)).toEqual([]);
    expect((await s.api(MEMBER, { op: "secrets.list" })).body).toEqual({ secrets: [] });
    expect(JSON.stringify(calls)).not.toContain("private-value");
  });

  it("any member sets, replaces and deletes; values never come back; every session gets it", async () => {
    const created = await s.api(MEMBER, { op: "secrets.put", name: "EXECUTOR_API_KEY", body: { value: VALUE } });
    expect(created).toMatchObject({ status: 201, body: { secret: { name: "EXECUTOR_API_KEY", layer: "organization", kind: "secret", file: false, updatedBy: { member: MEMBER.principal.subject, name: "Owner" } } } });
    expect(pushes).toEqual([{}]);
    expect((await s.forSession(SESSION.key, SESSION.ownerId)).find((x) => x.name === "EXECUTOR_API_KEY")?.value).toBe(VALUE);

    const replaced = await s.api(as(MEMBER.principal.subject, "opc"), { op: "secrets.put", name: "EXECUTOR_API_KEY", body: { value: "sk-new" } });
    expect(replaced.status).toBe(200);
    const listed = await s.api(MEMBER, { op: "secrets.list" });
    expect(JSON.stringify(listed)).not.toContain("sk-");
    expect(listed.body).toMatchObject({ secrets: [{ name: "EXECUTOR_API_KEY", createdBy: { member: MEMBER.principal.subject } }] });

    expect((await s.api(MEMBER, { op: "secrets.delete", name: "EXECUTOR_API_KEY" })).status).toBe(204);
    expect((await s.api(MEMBER, { op: "secrets.delete", name: "EXECUTOR_API_KEY" })).error?.code).toBe("secret_not_found");
    const events = (await s.api(MEMBER, { op: "secrets.events", name: "EXECUTOR_API_KEY" })).body as { events: Array<{ action: string; via: string }> };
    expect(events.events.map((e) => [e.action, e.via])).toEqual([["delete", "app"], ["replace", "opc"], ["set", "app"]]);
  });

  it("lists variables with their values, counts narrower copies that win, and records Slack changes too", async () => {
    await s.api(MEMBER, { op: "secrets.put", name: "OPENAI_BASE_URL", body: { value: "https://proxy.example", variable: true } });
    await submit(submission("OPENAI_KEY", "x", "workspace"), "U_OWNER");
    await submit(submission("OPENAI_KEY", "y", "session"), "U_OWNER");
    await submit(submission("OPENAI_KEY", "z", "user"), "U_OWNER");
    const { secrets } = (await s.api(MEMBER, { op: "secrets.list" })).body as { secrets: Array<Record<string, unknown>> };
    expect(secrets).toEqual([
      expect.objectContaining({ name: "OPENAI_BASE_URL", kind: "variable", value: "https://proxy.example" }),
      expect.objectContaining({ name: "OPENAI_KEY", kind: "secret", updatedBy: { slackUserId: "U_OWNER" }, overriddenIn: { threads: 1, people: 1 } }),
    ]);
    expect(secrets[1]).not.toHaveProperty("value");
    const events = (await s.api(MEMBER, { op: "secrets.events", name: "OPENAI_KEY" })).body as { events: Array<{ via: string }> };
    expect(events.events).toEqual([expect.objectContaining({ action: "set", via: "slack", actor: { slackUserId: "U_OWNER" } })]);
  });

  it("refuses reserved names, base URLs as secrets, bad bodies, and a full layer", async () => {
    const put = (name: string, body: unknown) => s.api(MEMBER, { op: "secrets.put", name, body });
    expect((await put("NODE_OPTIONS", { value: "x" })).error?.code).toBe("invalid_name");
    expect((await put("PIP_INDEX_URL", { value: "x", variable: true })).error?.code).toBe("invalid_name");
    expect((await put("OPENAI_BASE_URL", { value: "x" })).error?.code).toBe("invalid_name");
    expect((await put("A", {})).error).toMatchObject({ code: "invalid_request", field: "value" });
    expect((await put("A", { value: "x", file: true, variable: true })).error?.code).toBe("invalid_request");
    expect((await put("A", { value: "x".repeat(64 * 1024 + 1) })).status).toBe(413);
    for (let i = 0; i < 200; i++) await s.api(as(`usr_${i}`), { op: "secrets.put", name: `K${i}`, body: { value: "v" } });
    expect((await put("ONE_TOO_MANY", { value: "v" })).error?.code).toBe("limit_reached");
  });

  it("lists and deletes a session's own secrets; only their creator or an admin replaces or deletes one (opc secrets)", async () => {
    const OTHER = as("usr_01jother000000000000000000");
    const ADMIN: ApiRequest = { ...as("usr_01jadmin000000000000000000"), principal: { ...as("usr_01jadmin000000000000000000").principal, admin: true } };
    const op = <T extends object>(o: T) => ({ ...o, sessionId: "cs_test" });
    expect((await s.api(MEMBER, op({ op: "secrets.session.put" as const, name: "TOKEN", body: { value: "v1", file: true } }), SESSION.key)).status).toBe(204);
    await submit(submission("FROM_SLACK", "v", "session"), "U_OWNER");

    // Names and metadata, never a value; only this session's layer.
    await s.api(MEMBER, { op: "secrets.put", name: "ORG_WIDE", body: { value: "o" } });
    const listed = await s.api(OTHER, op({ op: "secrets.session.list" as const }), SESSION.key);
    expect(JSON.stringify(listed)).not.toContain("v1");
    expect(listed).toEqual({
      status: 200,
      body: {
        secrets: [
          { name: "FROM_SLACK", scope: "session", sessionId: "cs_test", kind: "secret", file: false, effective: true, setBy: { id: "U_OWNER", name: "U_OWNER", via: "slack", client: null }, updatedAt: expect.any(String) },
          { name: "TOKEN", scope: "session", sessionId: "cs_test", kind: "secret", file: true, effective: true, setBy: { id: MEMBER.principal.subject, name: "Owner", via: "app", client: null }, updatedAt: expect.any(String) },
        ],
      },
    });

    // Someone else adds a new name, but neither replaces nor deletes another's.
    expect((await s.api(OTHER, op({ op: "secrets.session.put" as const, name: "THEIRS", body: { value: "t" } }), SESSION.key)).status).toBe(204);
    const replace = await s.api(OTHER, op({ op: "secrets.session.put" as const, name: "TOKEN", body: { value: "v2" } }), SESSION.key);
    expect(replace).toEqual({ status: 403, error: { code: "forbidden", reason: "not_secret_owner", message: "Only the person who set TOKEN (Owner) or an organization admin can replace or delete it." } });
    expect((await s.api(OTHER, op({ op: "secrets.session.delete" as const, name: "TOKEN" }), SESSION.key)).error?.reason).toBe("not_secret_owner");
    // A secret set in Slack is its linked member's.
    // Its refusal names the Slack creator, asked of Slack when no name was recorded.
    expect((await s.api(MEMBER, op({ op: "secrets.session.delete" as const, name: "FROM_SLACK" }), SESSION.key)).error).toMatchObject({ reason: "not_secret_owner", message: "Only the person who set FROM_SLACK (Name of U_OWNER) or an organization admin can replace or delete it." });
    links.U_OWNER = MEMBER.principal.subject;
    expect((await s.api(MEMBER, op({ op: "secrets.session.delete" as const, name: "FROM_SLACK" }), SESSION.key)).status).toBe(204);
    // The creator replaces, and stays the creator; an admin deletes anyone's.
    expect((await s.api(MEMBER, op({ op: "secrets.session.put" as const, name: "TOKEN", body: { value: "v2" } }), SESSION.key)).status).toBe(204);
    expect((await s.api(OTHER, op({ op: "secrets.session.delete" as const, name: "TOKEN" }), SESSION.key)).status).toBe(403);
    expect((await s.api(ADMIN, op({ op: "secrets.session.delete" as const, name: "TOKEN" }), SESSION.key)).status).toBe(204);
    expect((await s.api(ADMIN, op({ op: "secrets.session.delete" as const, name: "TOKEN" }), SESSION.key)).error?.code).toBe("secret_not_found");
    expect((await s.api(MEMBER, op({ op: "secrets.session.list" as const }))).error?.code).toBe("session_not_found");
    expect(pushes.filter((p) => p.key === SESSION.key).length).toBeGreaterThanOrEqual(4);
  });

  it("in Slack, !secret rm and the form follow the same owner rule for session secrets", async () => {
    const MEMBER_ID = "usr_01jabcdefghjkmnpqrstvwxyz0";
    await s.api(as(MEMBER_ID), { op: "secrets.session.put", sessionId: "cs_test", name: "TOKEN", body: { value: "v" } }, SESSION.key);
    const refusal = "Only the person who set TOKEN (Owner) or an organization admin can replace or delete it.";
    // A Slack user with no linked member adds new names only.
    expect(await s.submit(submission("TOKEN", "x", "session"), "U_OTHER")).toEqual({ errors: { scope: refusal } });
    expect((await submit(submission("NEW_ONE", "x", "session"), "U_OTHER")).errors).toBeUndefined();
    await s.command({ kind: "rm", name: "TOKEN" }, inSession("U_OTHER"));
    expect(last("chat.postEphemeral")?.text).toBe(refusal);
    // Through a linked member: the creator, or an admin.
    links.U_OTHER = "usr_01jadmin000000000000000000";
    admins.add("usr_01jadmin000000000000000000");
    await s.command({ kind: "rm", name: "TOKEN" }, inSession("U_OTHER"));
    expect(last("chat.postEphemeral")?.text).toContain("Removed `TOKEN`");
  });

  it("limits one caller to 30 changes a minute", async () => {
    for (let i = 0; i < 30; i++) expect((await s.api(MEMBER, { op: "secrets.put", name: `K${i}`, body: { value: "v" } })).status).toBe(201);
    expect((await s.api(MEMBER, { op: "secrets.put", name: "K30", body: { value: "v" } })).status).toBe(429);
  });
});
