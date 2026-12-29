import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { BotAudience } from "../src/api-objects/bot.js";
import { mayRead, mayWrite, NOBODY, type Principal } from "../src/auth/principal.js";
import { memberId } from "../src/ids/session-ids.js";
import { accessOf } from "../src/actors/org/access.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { sessionRow } from "../src/actors/org/feed-rows.js";
import { readSession } from "../src/actors/org/records.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { AccountDurableObject } from "../src/edge/account-do.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { routeComputerApi } from "../src/http/api/dispatch.js";
import { open, publish } from "./published-bot.js";

/**
 * What a published bot can use, over the API (design 031 3.1, 7). Permissions: an entry gives everyone who can talk to
 * the bot answers drawn from the owner's account, so who may change the list, and to what, is what is checked. From the
 * request to the rows, through the real route, Org, Computer and Account; GitHub's list of repositories is given.
 */

const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject>; COMPUTERS: DurableObjectNamespace; ACCOUNTS: DurableObjectNamespace<AccountDurableObject> };
vi.setConfig({ testTimeout: 30_000 });

const [ANA, BEN, CAT] = ["usr_a", "usr_b", "usr_c"] as [string, string, string];
const PEOPLE: BotAudience = { people: [ANA, BEN] };
let worlds = 0;

async function world(audience: BotAudience = PEOPLE) {
  const n = ++worlds;
  const org = `org_grants${n}`;
  const [BOT, PRIVATE] = [`cs_${n.toString(16).padStart(12, "0")}0f01`, `cs_${n.toString(16).padStart(12, "0")}0f02`];
  const person = (subject: string): Principal => ({ org, subject, kind: "key", via: "api", scopes: ["sessions:read", "sessions:write", "work:read", "work:write"], audiences: ["org", `member:${subject}`], admin: false, credential: { id: "key_1", expiresAt: null } });
  const agent = (id: string): Principal => ({ ...person(ANA), subject: id, kind: "agent", via: "agent", audiences: [], session: id });
  const call = async (as: string | Principal, method: string, path: string, body?: unknown, idem?: string): Promise<{ status: number; body: any }> => {
    const url = new URL(`https://blue.test/v1/computer${path}`);
    const identity = { kind: "user", userId: "user_1", accountId: org, organizationId: org, ocPrincipal: typeof as === "string" ? person(as) : as } as RequestIdentity;
    const request = new Request(url, { method, headers: { "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await routeComputerApi(request, env as never, identity, org, { computerApi: vi.fn() } as never, url.pathname.slice("/v1/computer".length));
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const stub = bindings.ORGS.getByName(org);
  await stub.listBots(person(ANA), {});
  const store = <T>(fn: (sql: Sql) => T): Promise<T> => runInDurableObject(stub, (_i, state) => fn(sqlOf(state.storage)));
  await store((sql) => {
    publish(sql, BOT, org, null, audience);
    open(sql, BOT);
  });
  await stub.createSession(person(ANA), { id: PRIVATE });
  expect((await call(ANA, "POST", "/bots", { from: PRIVATE })).status).toBe(201);

  // The organization's computer: whose dashboard user each member is, and what its GitHub App reaches.
  const reached = [{ id: 77, fullName: "acme/billing" }];
  await runInDurableObject(bindings.COMPUTERS.getByName(org), (instance, state) => {
    state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('accountId', ?), ('repositories', ?)", org, JSON.stringify(reached));
    for (const m of [ANA, BEN]) state.storage.sql.exec("INSERT INTO dashboard_members (member, user_id) VALUES (?, ?)", m, `user_${m}`);
    Object.assign(instance, { refreshRepositories: async () => reached, relist: async () => reached });
  });
  /** A connected connector of `owner`'s, with two tools of which `approved` is. */
  const connection = (owner: string, name: string, approved: string | null = "read"): Promise<string> =>
    runInDurableObject(bindings.ACCOUNTS.getByName(org), (instance, state) => {
      const connectors = instance.connectors();
      const { connector } = connectors.createConnector({ name, url: `https://${name.toLowerCase()}.example/mcp`, auth: "none", addedBy: owner });
      const { id } = connectors.createConnection({ connectorId: connector.id, ownerUserId: `user_${owner}`, label: owner })!;
      const { sql } = state.storage;
      sql.exec("UPDATE connections SET status = 'connected' WHERE id = ?", id);
      ["read", "wipe"].forEach((tool, i) => {
        sql.exec("INSERT INTO connector_tools (connection_id, name, position, digest, definition_json, approved_digest, approved_definition_json) VALUES (?, ?, ?, ?, '{}', ?, '{}')", id, tool, i, `d_${tool}`, tool === approved ? `d_${tool}` : null);
        sql.exec("INSERT INTO connector_tool_aliases (alias, connection_id, tool, digest) VALUES (?, ?, ?, ?)", `${id}_${tool}`, id, tool, `d_${tool}`);
      });
      return id;
    });
  const at = `/bots/${BOT}/grants`;
  const events = async () => (await call(ANA, "GET", `/bots/${BOT}/events?types=bot.grants.changed`)).body.events.map((e: any) => [e.data.change, e.data.grant.label]);
  const admins = (list: string[]) => store((sql) => void sql.exec("UPDATE meta SET admins = ? WHERE k = 1", JSON.stringify(list)));
  return { BOT, PRIVATE, at, stub, person, agent, call, store, connection, events, admins };
}

const error = (r: { status: number; body: any }) => [r.status, r.body?.error?.code, r.body?.error?.reason ?? r.body?.error?.field];

describe("what a published bot can use", () => {
  it("is put, listed and taken by its owner, each change once on the feed and in rev", async () => {
    const { at, call, connection, events } = await world();
    const linear = await connection(ANA, "Linear");
    expect((await call(ANA, "GET", at)).body).toEqual({ grants: [], rev: 0 });

    const put = await call(ANA, "PUT", `${at}/connection/${linear}`, { rev: 0 }, "put-1");
    expect(put).toMatchObject({ status: 200, body: { rev: 1, grants: [{ kind: "connection", id: linear, label: `Linear as ${ANA}`, rights: "use", tools: [{ name: "read", digest: "d_read" }], available: true, addedBy: ANA }] } });
    // The answer was lost: the same request again is the same answer, with the `rev` it was sent with.
    expect(await call(ANA, "PUT", `${at}/connection/${linear}`, { rev: 0 }, "put-1")).toEqual(put);
    // Once more as a new request changes nothing, and says nothing.
    expect((await call(ANA, "PUT", `${at}/connection/${linear}`, { rev: 1 })).body.rev).toBe(1);

    const both = await call(ANA, "PUT", `${at}/repository/77`, { rev: 1, rights: "read" });
    expect(both.body.grants.map((g: any) => [g.kind, g.label, g.rights])).toEqual([["connection", `Linear as ${ANA}`, "use"], ["repository", "acme/billing", "read"]]);
    expect((await call(ANA, "GET", at)).body).toEqual({ grants: both.body.grants, rev: 2 });

    const gone = await call(ANA, "DELETE", `${at}/repository/77?rev=2`);
    expect(gone.body).toMatchObject({ rev: 3, notice: "Commits the bot has not pushed to this repository will be lost." });
    const none = await call(ANA, "DELETE", `${at}/connection/${linear}`);
    expect(none.body).toEqual({ grants: [], rev: 4 });
    expect(await events()).toEqual([["added", `Linear as ${ANA}`], ["added", "acme/billing"], ["removed", "acme/billing"], ["removed", `Linear as ${ANA}`]]);
  });

  it("a write made from an earlier list is refused, and so is one after who can talk to it changed", async () => {
    const { BOT, at, call } = await world();
    await call(ANA, "PUT", `${at}/repository/77`, { rev: 0 });
    expect(error(await call(ANA, "PUT", `${at}/repository/77`, { rev: 0 }))).toEqual([409, "conflict", "rev_moved"]);
    expect((await call(ANA, "PATCH", `/bots/${BOT}`, { audience: { people: [CAT, ANA, CAT] } })).body.audience).toEqual({ people: [ANA, CAT] });
    expect(error(await call(ANA, "DELETE", `${at}/repository/77?rev=1`))).toEqual([409, "conflict", "rev_moved"]);
    expect((await call(ANA, "GET", at)).body).toMatchObject({ rev: 2, grants: [{ id: "77" }] });
  });

  it("is only what its owner has to give: their own connection, tools as approved, a repository the organization reaches", async () => {
    const { at, call, connection } = await world();
    const [bens, anas] = [await connection(BEN, "Linear"), await connection(ANA, "Notion")];
    const put = async (entry: string, body: object = {}) => error(await call(ANA, "PUT", `${at}/${entry}`, { rev: 0, ...body }));
    expect(await put(`connection/${bens}`)).toEqual([404, "not_found", undefined]);
    expect(await put("connection/con_none")).toEqual([404, "not_found", undefined]);
    expect(await put(`connection/${anas}`, { tools: [{ name: "wipe", digest: "d_wipe" }] })).toEqual([409, "refused", "tool_not_approved"]);
    expect(await put(`connection/${await connection(ANA, "Asana", null)}`)).toEqual([409, "refused", "no_approved_tools"]);
    expect(await put("repository/78")).toEqual([404, "not_found", undefined]);
    expect(error(await call(ANA, "PUT", `${at}/repository/77`, {}))).toEqual([400, "invalid_request", "rev"]);
    expect(await put("repository/77", { rights: "write" })).toEqual([400, "invalid_request", "rights"]);
    expect(await put("secret/API_KEY")).toEqual([404, "not_found", undefined]);
    expect((await call(ANA, "GET", at)).body).toEqual({ grants: [], rev: 0 });
  });

  it("is its owner's: no one who talks to it, no agent, not even the bot's own", async () => {
    const { BOT, PRIVATE, at, call, agent, connection } = await world();
    const linear = await connection(BEN, "Linear");
    for (const who of [BEN, CAT, agent(PRIVATE), agent(BOT)]) {
      for (const [method, path, body] of [["GET", at], ["PUT", `${at}/connection/${linear}`, { rev: 0 }], ["DELETE", `${at}/repository/77`]] as const) {
        const { status } = await call(who, method, path, body);
        if (typeof who === "string") expect(status).toBe(404);
        else expect([403, 404], `${who.subject} ${method}`).toContain(status);
      }
    }
    expect((await call(ANA, "GET", at)).body).toEqual({ grants: [], rev: 0 });
    // A private bot has no list: it uses what its owner does.
    expect(error(await call(ANA, "GET", `/bots/${PRIVATE}/grants`))).toEqual([409, "refused", "not_published"]);
    expect((await call(BEN, "GET", `/bots/${PRIVATE}/grants`)).status).toBe(404);
  });

  it("a connection for everyone needs an owner who is an admin, whichever of the two comes first", async () => {
    const { BOT, at, call, connection, admins } = await world("org");
    const linear = await connection(ANA, "Linear");
    expect(error(await call(ANA, "PUT", `${at}/connection/${linear}`, { rev: 0 }))).toEqual([403, "forbidden", "owner_cannot_give"]);
    expect((await call(ANA, "PUT", `${at}/repository/77`, { rev: 0 })).status).toBe(200);
    expect((await call(ANA, "PATCH", `/bots/${BOT}`, { audience: PEOPLE })).status).toBe(200);
    expect((await call(ANA, "PUT", `${at}/connection/${linear}`, { rev: 2 })).status).toBe(200);
    expect(error(await call(ANA, "PATCH", `/bots/${BOT}`, { audience: "org" }))).toEqual([403, "forbidden", "owner_cannot_give"]);
    await admins([ANA]);
    expect((await call(ANA, "PATCH", `/bots/${BOT}`, { audience: "org" })).body.audience).toBe("org");
  });

  it("an ended bot is given nothing; what it had can be taken", async () => {
    const { BOT, at, call, stub, person } = await world();
    await call(ANA, "PUT", `${at}/repository/77`, { rev: 0 });
    await stub.mutate({ ...person(ANA), kind: "member", via: "app" }, { name: "thread.done", args: { sid: BOT }, idem: "done" });
    expect(error(await call(ANA, "PUT", `${at}/repository/77`, { rev: 1 }))).toEqual([409, "refused", "bot_ended"]);
    expect((await call(ANA, "DELETE", `${at}/repository/77`)).body.grants).toEqual([]);
  });
});

describe("who can talk to it", () => {
  it("is its owner's to change, and only of a published bot", async () => {
    const { BOT, PRIVATE, call } = await world();
    expect((await call(BEN, "PATCH", `/bots/${BOT}`, { audience: "org" })).status).toBe(404);
    expect(error(await call(ANA, "PATCH", `/bots/${PRIVATE}`, { audience: "org" }))).toEqual([409, "refused", "not_published"]);
    for (const audience of ["everyone", { people: ["someone"] }, { people: [NOBODY] }, null]) expect(error(await call(ANA, "PATCH", `/bots/${BOT}`, { audience }))).toEqual([400, "invalid_request", "audience"]);
    await call(ANA, "PATCH", `/bots/${BOT}`, { audience: { people: [CAT] } });
    expect((await call(BEN, "POST", `/bots/${BOT}/conversations/me/messages`, { text: "Hi" })).status).toBe(404);
    expect((await call(CAT, "POST", `/bots/${BOT}/conversations/me/messages`, { text: "Hi" })).status).toBe(202);
  });

  it("its owner's feed says it is published, ended too, and that their private bot is not", async () => {
    const { BOT, PRIVATE, call, store } = await world();
    const conversation = (await call(ANA, "POST", `/bots/${BOT}/conversations/me/messages`, { text: "Hi" })).body.sessionId as string;
    const published = (id: string) => store((sql) => sessionRow(sql, readSession(sql, id)!).published);
    expect([await published(BOT), await published(PRIVATE), await published(conversation)]).toEqual([true, false, false]);
    await store((sql) => void sql.exec("UPDATE session SET done_at = 1 WHERE id = ?", BOT));
    expect(await published(BOT)).toBe(true);
  });

  it("they read its card: what it can use by name, without an id or a tool; nobody else does", async () => {
    const { BOT, PRIVATE, at, call, connection } = await world();
    const linear = await connection(ANA, "Linear");
    await call(ANA, "PUT", `${at}/connection/${linear}`, { rev: 0 });
    const card = await call(BEN, "GET", `/bots/${BOT}/card`);
    expect(card).toMatchObject({ status: 200, body: { id: BOT, state: "published", maker: { id: ANA }, canUse: [{ kind: "connection", label: "Linear", rights: "use", available: true }] } });
    expect(card.body.notice).toContain("can read this chat");
    expect(JSON.stringify(card.body)).not.toContain(linear);
    expect(JSON.stringify(card.body.canUse)).not.toContain(ANA);
    // A second account there is the same line: that there are two says something of the owner too.
    expect((await call(ANA, "PUT", `${at}/connection/${await connection(ANA, "Linear")}`, { rev: 1 })).body.grants).toHaveLength(2);
    expect((await call(BEN, "GET", `/bots/${BOT}/card`)).body.canUse).toEqual(card.body.canUse);
    expect((await call(CAT, "GET", `/bots/${BOT}/card`)).status).toBe(404);
    expect((await call(BEN, "GET", `/bots/${PRIVATE}/card`)).status).toBe(404);
    expect(error(await call(ANA, "GET", `/bots/${PRIVATE}/card`))).toEqual([409, "refused", "not_published"]);
    // Someone taken out keeps what was said, and learns no more of what it can use.
    await call(BEN, "POST", `/bots/${BOT}/conversations/me/messages`, { text: "Hi" });
    await call(ANA, "PATCH", `/bots/${BOT}`, { audience: { people: [CAT] } });
    expect((await call(BEN, "GET", `/bots/${BOT}/conversations/me`)).status).toBe(200);
    expect((await call(BEN, "GET", `/bots/${BOT}/card`)).status).toBe(404);
  });
});

/**
 * Any of a bot's sessions can be made to say what its key reads, so each key reads its own conversation: another
 * speaker's ask, or the owner's account, read there is told there (design 031 2, guarantee 8).
 */
describe("what each reader is given of its needs and events", () => {
  /** Ben and Cat each talk to it; Cat's session asked for a repository and for the owner's Linear, and has a question for Cat. */
  const asked = async () => {
    const w = await world({ people: [ANA, BEN, CAT] });
    await w.connection(ANA, "Linear");
    const say = async (who: string) => (await w.call(who, "POST", `/bots/${w.BOT}/conversations/me/messages`, { text: `I am ${who}` })).body.sessionId as string;
    const [ben, cat] = [await say(BEN), await say(CAT)];
    const ask = (sid: string, body: object) => w.call(w.agent(sid), "POST", `/work/threads/${sid}/asks`, { reason: "for Cat's question", ...body }, `ask-${Math.random()}`);
    const repository = () => ask(cat, { kind: "repository", id: "acme/billing" });
    await w.store((sql) => void sql.exec("INSERT INTO need (id, session_id, what, state, at_seq, created_at, version, audience) VALUES ('nd_question1', ?, 'Which quarter?', 'open', 0, 5, 1, ?)", cat, `member:${CAT}`));
    // What the runner records of a message once it takes it; no runner starts here.
    await w.store((sql) => {
      for (const [sid, text] of [[ben, "one"], [cat, "one"], [ben, "two"], [cat, "two"], [cat, "three"]] as const)
        sql.exec("INSERT INTO bot_event (bot, key, type, session_id, data, at) VALUES (?, ?, 'message.received', ?, ?, 5)", w.BOT, `${sid}:${text}`, sid, JSON.stringify({ messageId: `m_${text}`, text, truncated: false }));
    });
    const read = async (who: string | Principal, path: string) => (await w.call(who, "GET", path)).body;
    const needs = async (who: string | Principal) => (await read(who, `/bots/${w.BOT}/needs`)).needs.map((n: any) => n.what);
    const feed = async (who: string | Principal) => (await read(who, `/bots/${w.BOT}/events?limit=500`)).events as any[];
    return { ...w, ben, cat, ask, repository, read, needs, feed };
  };

  it("a conversation's key and a speaker read their own; the bot's key every conversation; the owner's asks are the owner's", async () => {
    const w = await asked();
    expect((await w.repository()).status).toBe(200);
    await w.call(ANA, "PUT", `${w.at}/connection/${await w.connection(ANA, "Notion")}`, { rev: 0 });
    const ASK = "acme/billing";

    expect(await w.needs(w.agent(w.ben))).toEqual([]);
    expect(await w.needs(BEN)).toEqual([]);
    expect(await w.needs(w.agent(w.cat))).toEqual(["Which quarter?"]);
    expect(await w.needs(CAT)).toEqual(["Which quarter?"]);
    expect(await w.needs(w.agent(w.BOT))).toEqual(["Which quarter?"]);
    expect((await w.needs(ANA)).filter((n: string) => n.includes(ASK))).toHaveLength(1);

    const sources = async (who: string | Principal) => [...new Set((await w.feed(who)).map((e) => e.sessionId))].sort();
    expect(await sources(w.agent(w.ben))).toEqual([w.ben]);
    expect(await sources(BEN)).toEqual([w.ben]);
    expect(await sources(w.agent(w.cat))).toEqual([w.cat]);
    expect(await sources(CAT)).toEqual([w.cat]);
    expect(await sources(w.agent(w.BOT))).toEqual([w.ben, w.cat].sort());
    expect(await sources(ANA)).toEqual([w.BOT, w.ben, w.cat].sort());

    // Nor by the other reads an agent beneath the bot has of it.
    for (const sid of [w.ben, w.cat, w.BOT]) {
      for (const path of [`/bots/${w.BOT}/needs`, `/bots/${w.BOT}/events`, `/work/threads/${w.BOT}/page`, "/work"]) {
        const body = JSON.stringify(await w.read(w.agent(sid), path));
        expect(body, `${sid} ${path}`).not.toContain(ASK);
        expect(body, `${sid} ${path}`).not.toContain(` as ${ANA}`);
      }
    }
  });

  it("nor does a cursor say that the owner was asked: it names an event of the reader's own", async () => {
    const w = await asked();
    const end = async (who: string | Principal) => (await w.read(who, `/bots/${w.BOT}/events?limit=500`)).cursor as string;
    const readers = [BEN, w.agent(w.ben), CAT, w.agent(w.cat), w.agent(w.BOT)];
    const before = await Promise.all(readers.map(end));
    const owners = await end(ANA);
    await w.repository();
    expect(await Promise.all(readers.map(end))).toEqual(before);
    expect(await end(ANA)).not.toBe(owners);
    // It is where they read on from; and nobody else's is.
    const after = (who: string, c: string) => w.call(who, "GET", `/bots/${w.BOT}/events?after=${encodeURIComponent(c)}`);
    expect((await after(BEN, before[0]!)).body.events).toEqual([]);
    for (const other of [before[2]!, owners]) expect(error(await after(BEN, other)).slice(0, 2)).toEqual([409, "reset"]);
    const [first, ...rest] = await w.feed(CAT);
    const page = (await w.call(CAT, "GET", `/bots/${w.BOT}/events?limit=1`)).body;
    expect(page).toMatchObject({ events: [first], hasMore: true });
    expect((await after(CAT, page.cursor)).body.events).toEqual(rest);
    const back = (await w.call(CAT, "GET", `/bots/${w.BOT}/events?before=latest&limit=${rest.length}`)).body;
    expect((await w.call(CAT, "GET", `/bots/${w.BOT}/events?before=${encodeURIComponent(back.cursor)}`)).body.events).toEqual([first]);
  });

  it("a no holds until the owner gives it on the list themselves; what they take away after may be asked for again", async () => {
    const w = await asked();
    const owner: Principal = { ...w.person(ANA), kind: "member", via: "app" };
    const open = () => w.store((sql) => sql.exec<{ id: string }>("SELECT id FROM need WHERE session_id = ? AND state = 'open'", w.BOT)[0]!.id);
    const no = [(needId: string) => ({ name: "need.answer", args: { needId, option: 1 } }), (needId: string) => ({ name: "page.dismiss", args: { sid: w.BOT, needId } })];
    for (const [i, say] of no.entries()) {
      expect((await w.repository()).status).toBe(200);
      expect(await w.stub.mutate(owner, { ...say(await open()), idem: `no-${i}` } as never)).not.toHaveProperty("error");
      expect(error(await w.repository())).toEqual([409, "refused", "declined"]);
      const { rev } = (await w.call(ANA, "GET", w.at)).body;
      expect((await w.call(ANA, "PUT", `${w.at}/repository/77`, { rev })).body.grants).toMatchObject([{ id: "77" }]);
      expect(error(await w.repository())).toEqual([409, "refused", "already_given"]);
      await w.call(ANA, "DELETE", `${w.at}/repository/77`);
    }
    expect((await w.repository()).status).toBe(200);
  });
});

/** Every key without a recorded maker is one member, so it is never the owner, nor someone the bot talks to. */
describe("a key that does not say who made it", () => {
  it("is the member an empty name gives", async () => expect(await memberId("")).toBe(NOBODY));

  // As if such a key had made the bot: the one case in which the rows alone would call it the owner.
  const theirs = async () => {
    const w = await world("org");
    const ben = (await w.call(BEN, "POST", `/bots/${w.BOT}/conversations/me/messages`, { text: "Hello" })).body.sessionId as string;
    await w.store((sql) => void sql.exec("UPDATE session SET owner = ?, audience = ? WHERE owner = ?", NOBODY, `member:${NOBODY}`, ANA));
    return { ...w, ben };
  };

  it.each([
    ["GET", "/bots/{bot}/grants", undefined],
    ["PUT", "/bots/{bot}/grants/repository/77", { rev: 0 }],
    ["DELETE", "/bots/{bot}/grants/repository/77", undefined],
    ["GET", "/bots/{bot}/uses", undefined],
    ["PATCH", "/bots/{bot}", { audience: "org" }],
  ])("%s %s is refused, saying which key to use", async (method, path, body) => {
    const { BOT, call } = await theirs();
    const r = await call(NOBODY, method, path.replace("{bot}", BOT), body);
    expect(error(r).slice(0, 2)).toEqual([403, "forbidden"]);
    expect(r.body.error.message).toContain("does not say who made it");
  });

  it("has what a private bot it made used, as the other keys without a maker do", async () => {
    const { PRIVATE, call, store } = await world();
    await store((sql) => void sql.exec("UPDATE session SET owner = ?, audience = ? WHERE id = ?", NOBODY, `member:${NOBODY}`, PRIVATE));
    expect(await call(NOBODY, "GET", `/bots/${PRIVATE}/uses`)).toMatchObject({ status: 200, body: { uses: [] } });
    expect(error(await call(NOBODY, "GET", `/bots/${PRIVATE}/grants`))).toEqual([409, "refused", "not_published"]);
  });

  it("reads no conversation and stops nothing", async () => {
    const { BOT, ben, call, store, person } = await theirs();
    for (const path of [`/sessions/${ben}`, `/sessions/${BOT}`, `/sessions/${ben}/events`]) expect((await call(NOBODY, "GET", path)).status, path).toBeGreaterThanOrEqual(403);
    expect((await call(NOBODY, "GET", `/bots/${BOT}/conversations/user:usr_b`)).status).toBeGreaterThanOrEqual(403);
    expect((await call(NOBODY, "POST", `/sessions/${ben}/interrupt`, {})).status).toBeGreaterThanOrEqual(403);
    const access = (await store((sql) => accessOf(sql, ben)))!;
    const key = { ...person(NOBODY), audiences: ["org", access.audience] };
    expect([mayRead(key, access, ben), mayWrite(key, "interrupt", access, ben), mayWrite(key, "turn", access, ben)]).toEqual([false, false, false]);
  });

  it("does not talk to one", async () => {
    const { BOT, call } = await world("org");
    expect((await call(NOBODY, "POST", `/bots/${BOT}/conversations/me/messages`, { text: "Hi" })).status).toBeGreaterThanOrEqual(403);
  });
});
