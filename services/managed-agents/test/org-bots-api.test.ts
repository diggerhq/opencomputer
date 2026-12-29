import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { recordUses, type UsedEntry } from "../src/actors/org/bot-uses.js";
import { USE_FRESH_MS } from "../src/actors/org/limits.js";
import { conversationId } from "../src/actors/org/conversations.js";
import { authored } from "../src/actors/org/mutations/doc.js";
import type { SessionLogDurableObject as SessionLog } from "../src/actors/session-log/durable-object.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { connectionCallSucceeded } from "../src/edge/connection-use.js";
import type { Connection } from "../src/protocol.js";
import { routeComputerApi } from "../src/http/api/dispatch.js";

/** The bots API (design 028 7), from the request to the stored rows: the real route, Org and SessionLog. */

const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject> };
// Each call is a round trip through three actors.
vi.setConfig({ testTimeout: 30_000 });

const ME = "usr_a";
let orgs = 0;

interface Answer {
  status: number;
  body: any;
}

/** An organization of its own, called as a person's API key unless another principal is given. */
function world() {
  const org = `org_bots${++orgs}`;
  const person = (subject: string, over: Partial<Principal> = {}): Principal => ({
    org, subject, kind: "key", via: "api", scopes: ["sessions:read", "sessions:write"], audiences: ["org", `member:${subject}`], admin: false, credential: { id: "key_1", expiresAt: null }, ...over,
  });
  const call = async (method: string, path: string, body?: unknown, o: { as?: Principal; idem?: string } = {}): Promise<Answer> => {
    const url = new URL(`https://blue.test/v1/computer${path}`);
    const identity = { kind: "user", userId: "user_1", accountId: org, organizationId: org, ocPrincipal: o.as ?? person(ME) } as RequestIdentity;
    const request = new Request(url, {
      method,
      headers: { "content-type": "application/json", ...(o.idem ? { "idempotency-key": o.idem } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const res = await routeComputerApi(request, env as never, identity, org, { computerApi: vi.fn() } as never, url.pathname.slice("/v1/computer".length));
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const store = <T>(fn: (sql: Sql) => T): Promise<T> => runInDurableObject(bindings.ORGS.getByName(org), (_instance, state) => fn(sqlOf(state.storage)));
  const made = async (body: object = {}): Promise<any> => {
    const r = await call("POST", "/bots", body);
    expect(r).toMatchObject({ status: 201 });
    return r.body;
  };
  /** Whether others read and write the bot and its conversations, as rows: no call shares one (design 031 1), and each route still asks who may. */
  const others = (id: string, let_: boolean) =>
    store((sql) => {
      // The hourly pass makes a bot its owner's again: a new organization's first is now.
      sql.exec("UPDATE _alarm SET at = ? WHERE purpose = 'age'", Date.now() + 3_600_000);
      const rows = let_ ? ["org", '"members"'] : [`member:${ME}`, JSON.stringify([`user:${ME}`])];
      sql.exec("UPDATE session SET audience = ?, writers = ? WHERE id = ? OR (parent_session = ? AND conversation_key IS NOT NULL)", ...rows, id, id);
    });
  const open = async (body: object = {}): Promise<any> => {
    const bot = await made(body);
    await others(bot.id, true);
    return bot;
  };
  return { org, person, call, store, made, open, others };
}

const error = (r: Answer) => [r.status, r.body.error.code, r.body.error.reason ?? r.body.error.field];
const event = (sql: Sql, bot: string, session: string, key: string, type = "message.sent", data: object = {}) =>
  sql.exec("INSERT INTO bot_event (bot, key, type, session_id, data, at) VALUES (?, ?, ?, ?, ?, ?)", bot, key, type, session, JSON.stringify(data), Date.now());

describe("a bot", () => {
  it("is made, talked to and read in three calls, and nothing says how it works inside", async () => {
    const w = world();
    const bot = await w.made({ name: "Support", doc: "Answers customers.\n\nBe brief." });
    expect(bot).toEqual({ id: expect.stringMatching(/^cs_/), name: "Support", summary: null, doc: { rev: 1, at: expect.any(String) }, settings: { model: expect.any(String), effort: null, mode: expect.any(String), speed: null }, state: "private", audience: null, maker: ME, publishedFrom: null, publishedAs: null, metadata: {}, cursor: expect.any(String), createdAt: expect.any(String), lastActiveAt: expect.anything(), endedAt: null });
    const sent = await w.call("POST", `/bots/${bot.id}/conversations/customer-7/messages`, { text: "Hello" });
    expect(sent).toMatchObject({ status: 202 });
    expect(Object.keys(sent.body).sort()).toEqual(["conversation", "cursor", "messageId", "sessionId"]);
    const feed = await w.call("GET", `/bots/${bot.id}/events?after=${sent.body.cursor}`);
    expect(feed).toMatchObject({ status: 200, body: { cursor: expect.any(String), hasMore: false } });
    expect(JSON.stringify([bot, sent.body, feed.body])).not.toMatch(/\bself\b/);
  });

  it("is a session that becomes one, once; not one beneath another", async () => {
    const w = world();
    const s = (await w.call("POST", "/sessions", {})).body.session.id;
    const under = (await w.call("POST", "/sessions", { parent: s })).body.session.id;
    expect(await w.call("POST", "/bots", { from: s })).toMatchObject({ status: 201, body: { id: s } });
    expect(await w.call("POST", "/bots", { from: s })).toMatchObject({ status: 200, body: { id: s } });
    expect(error(await w.call("POST", "/bots", { from: under }))).toEqual([409, "refused", "not_top"]);
    const { sessionId } = (await w.call("PUT", `/bots/${s}/conversations/me`)).body;
    expect(error(await w.call("POST", "/bots", { from: sessionId }))).toEqual([409, "refused", "is_conversation"]);
    const inSlack = (await w.call("POST", "/sessions", {})).body.session.id;
    await w.store((sql) => sql.exec("UPDATE session SET slack_thread_key = 'T1:C1:1.1' WHERE id = ?", inSlack));
    expect(error(await w.call("POST", "/bots", { from: inSlack }))).toEqual([409, "refused", "slack_thread"]);
    expect(error(await w.call("POST", "/bots", { from: s, name: "x" }))).toEqual([400, "invalid_request", "from"]);
  });

  it("is made whole whichever way it is made: who made it one, its check-ins and its owner's conversation", async () => {
    const w = world();
    const plain = (await w.call("POST", "/sessions", {})).body.session.id;
    const ids = [(await w.made()).id, (await w.call("POST", "/bots", { from: plain })).body.id];
    for (const id of ids) {
      const row = await w.store((sql) => sql.exec("SELECT bot, bot_by, checked_at, parent_session FROM session WHERE id = ?", id)[0]);
      expect(row).toEqual({ bot: 1, bot_by: `user:${ME}`, checked_at: expect.any(Number), parent_session: null });
      expect((await w.call("GET", `/bots/${id}/conversations/me`)).status).toBe(200);
    }
    // Only one that was a thread before can be that again: a bot made new has no op to undo.
    expect(await w.store((sql) => sql.exec("SELECT session_id FROM op WHERE name = 'thread.bot'"))).toEqual([{ session_id: plain }]);
    expect(error(await w.call("POST", "/sessions", { bot: true }))).toEqual([400, "invalid_request", "bot"]);
  });

  it("is read by an agent that sees it, and written to by people only", async () => {
    const w = world();
    const { id } = await w.open();
    const k = (await w.call("PUT", `/bots/${id}/conversations/k`)).body.sessionId;
    const other = (await w.call("PUT", `/bots/${id}/conversations/other`)).body.sessionId;
    await w.store((sql) => {
      event(sql, id, k, "1", "message.sent", { text: "mine" });
      event(sql, id, other, "2", "message.sent", { text: "theirs" });
    });
    const agentOf = (session: string): Principal => w.person(session, { kind: "agent", via: "agent", session, scopes: ["work:read", "work:write", "sessions:read", "sessions:write"], audiences: [] });
    const texts = async (as: Principal) => (await w.call("GET", `/bots/${id}/events`, undefined, { as })).body.events.map((e: any) => e.data.text);
    expect(await texts(agentOf(id))).toEqual(["mine", "theirs"]);
    // A conversation's agent: whether it finds the bot or not, no other conversation.
    const own = agentOf(k);
    for (const path of ["", "/events", "/conversations", "/conversations/other", "/needs"]) {
      const r = await w.call("GET", `/bots/${id}${path}`, undefined, { as: own });
      expect([path, JSON.stringify(r.body).includes("theirs"), JSON.stringify(r.body).includes(other)]).toEqual([path, false, false]);
    }
    const as = agentOf(id);
    const writes: [string, string, object | undefined, unknown[]][] = [
      ["POST", `/bots/${id}/conversations/k/messages`, { text: "x" }, [403, "forbidden", "writers_only"]],
      ["PUT", `/bots/${id}/conversations/new`, undefined, [403, "forbidden", "writers_only"]],
      ["POST", `/bots/${id}/tell`, { text: "x" }, [403, "forbidden", "writers_only"]],
      ["PUT", `/bots/${id}/doc`, { text: "x", baseRev: 0 }, [403, "forbidden", "owner_only"]],
      ["PATCH", `/bots/${id}`, { name: "x" }, [403, "forbidden", "owner_only"]],
      ["DELETE", `/bots/${id}`, undefined, [403, "forbidden", "owner_only"]],
      ["POST", "/bots", {}, [403, "forbidden", "members_only"]],
      ["POST", "/bots", { from: id }, [403, "forbidden", "owner_only"]],
      ["PUT", `/bots/${id}/conversations/me`, undefined, [400, "invalid_request", "key"]],
    ];
    for (const [method, path, body, refusal] of writes) expect([method, path, ...error(await w.call(method, path, body, { as }))]).toEqual([method, path, ...refusal]);
  });

  it("is changed and ended by its owner; an ended one is read as before and written to by nobody, until it is opened again", async () => {
    const w = world();
    const bot = await w.open({ name: "One" });
    const other = w.person("usr_b");
    expect(await w.call("PATCH", `/bots/${bot.id}`, { name: "Two", metadata: { a: "b" } })).toMatchObject({ status: 200, body: { name: "Two", metadata: { a: "b" } } });
    expect((await w.call("PATCH", `/bots/${bot.id}`, { metadata: { a: null, c: "d" } })).body.metadata).toEqual({ c: "d" });
    await w.call("PUT", `/bots/${bot.id}/conversations/k`);
    expect(error(await w.call("PATCH", `/bots/${bot.id}`, { name: "Mine" }, { as: other }))).toEqual([403, "forbidden", "owner_only"]);
    expect(error(await w.call("PATCH", `/bots/${bot.id}`, {}))[0]).toBe(400);
    expect(error(await w.call("PATCH", `/bots/${bot.id}`, { archived: true }))).toEqual([400, "invalid_request", "archived"]);
    expect(error(await w.call("PATCH", `/bots/${bot.id}`, { model: "no-such" }))[1]).toBe("unsupported_model");
    expect(error(await w.call("DELETE", `/bots/${bot.id}`, undefined, { as: other }))).toEqual([403, "forbidden", "owner_only"]);
    expect(await w.call("DELETE", `/bots/${bot.id}`)).toEqual({ status: 204, body: null });
    expect(await w.call("DELETE", `/bots/${bot.id}`)).toEqual({ status: 204, body: null });
    expect(await w.call("GET", `/bots/${bot.id}`)).toMatchObject({ status: 200, body: { name: "Two", endedAt: expect.any(String) } });
    for (const path of ["/events", "/needs", "/doc", "/conversations/k"]) expect([path, (await w.call("GET", `/bots/${bot.id}${path}`)).status]).toEqual([path, 200]);
    expect((await w.call("GET", `/bots/${bot.id}/conversations`)).body.conversations).toHaveLength(2);
    const listed = async (q: string) => (await w.call("GET", `/bots${q}`)).body.bots.map((b: { id: string }) => b.id);
    expect([await listed(""), await listed("?archived=true"), await listed("?archived=all")]).toEqual([[], [bot.id], [bot.id]]);
    expect(error(await w.call("GET", "/bots?archived=1"))).toEqual([400, "invalid_request", "archived"]);
    const writes: [string, string, object?][] = [["PATCH", "", { name: "x" }], ["POST", "/conversations/k/messages", { text: "x" }], ["PUT", "/conversations/k"], ["POST", "/needs/nd_0000000000000000/answer", { text: "x" }], ["PUT", "/doc", { text: "x", baseRev: 0 }], ["POST", "/tell", { text: "x" }]];
    for (const [method, path, body] of writes) expect([path, ...error(await w.call(method, `/bots/${bot.id}${path}`, body))]).toEqual([path, 409, "refused", "bot_ended"]);
    expect(error(await w.call("PATCH", `/bots/${bot.id}`, { name: "x" }, { as: other }))).toEqual([403, "forbidden", "owner_only"]);
    expect(await w.call("POST", "/bots", { from: bot.id })).toMatchObject({ status: 200, body: { id: bot.id, endedAt: null } });
    expect((await w.call("POST", `/bots/${bot.id}/conversations/k/messages`, { text: "x" })).status).toBe(202);
  });

  it("is not found by who may not see it, on every route", async () => {
    const w = world();
    const bot = await w.made();
    const plain = (await w.call("POST", "/sessions", {})).body.session.id;
    const routes: [string, string, object?][] = [
      ["GET", ""], ["PATCH", "", { name: "x" }], ["DELETE", ""], ["POST", "/conversations/a/messages", { text: "x" }], ["GET", "/conversations"], ["GET", "/conversations/a"], ["PUT", "/conversations/a"],
      ["GET", "/events"], ["GET", "/needs"], ["GET", "/uses"], ["POST", "/needs/nd_0000000000000000/answer", { text: "x" }], ["GET", "/doc"], ["PUT", "/doc", { text: "x", baseRev: 0 }], ["POST", "/tell", { text: "x" }],
    ];
    for (const [method, path, body] of routes) {
      expect([method, path, ...error(await w.call(method, `/bots/${bot.id}${path}`, body, { as: w.person("usr_b") })).slice(0, 2)]).toEqual([method, path, 404, "not_found"]);
      expect([method, path, ...error(await w.call(method, `/bots/${plain}${path}`, body)).slice(0, 2)]).toEqual([method, path, 404, "not_found"]);
      expect((await w.call(method, `/bots/nonsense${path}`, body)).status).toBe(404);
    }
  });
});

describe("a write", () => {
  it("sent again with its key gets its first answer, and another body is refused", async () => {
    const w = world();
    const one = await w.call("POST", "/bots", { name: "A" }, { idem: "k1" });
    expect(await w.call("POST", "/bots", { name: "A" }, { idem: "k1" })).toEqual(one);
    expect(error(await w.call("POST", "/bots", { name: "B" }, { idem: "k1" }))[1]).toBe("idempotency_conflict");
    expect((await w.call("GET", "/bots")).body.bots).toHaveLength(1);
    const say = () => w.call("POST", `/bots/${one.body.id}/conversations/a/messages`, { text: "x" }, { idem: "k2" });
    expect(await say()).toEqual(await say());
  });
});

describe("a conversation", () => {
  it("has the caller's key: `me`, or one of the client's own, whose case is kept", async () => {
    const w = world();
    const { id } = await w.open();
    const put = (key: string, as?: Principal) => w.call("PUT", `/bots/${id}/conversations/${key}`, undefined, as ? { as } : {});
    // Its owner's is made with it.
    expect(await put("me")).toMatchObject({ status: 200, body: { key: `user:${ME}`, botId: id, status: "idle", needs: [], lastMessageAt: null } });
    const theirs = await put("me", w.person("usr_b"));
    expect(theirs).toMatchObject({ status: 201, body: { key: "user:usr_b" } });
    expect(await put("Ada")).toMatchObject({ status: 201 });
    expect(await put("Ada")).toMatchObject({ status: 200 });
    expect(await put("ada")).toMatchObject({ status: 201, body: { key: "ada" } });
    for (const key of ["user%3Ausr_b", "%2E%2E%2E%20", "a%2Fb", "x".repeat(129)]) expect([key, ...error(await put(key))]).toEqual([key, 400, "invalid_request", "key"]);
    expect(await w.call("GET", `/bots/${id}/conversations/user%3Ausr_b`)).toMatchObject({ status: 200, body: { sessionId: theirs.body.sessionId } });
    expect((await w.call("GET", `/bots/${id}/conversations/none`)).status).toBe(404);
    expect((await w.call("GET", `/bots/${id}/conversations`)).body.conversations.map((c: { key: string }) => c.key).sort()).toEqual(["Ada", "ada", "user:usr_a", "user:usr_b"]);
  });

  it("is not opened over another session that has its id", async () => {
    const w = world();
    const { id } = await w.made();
    const squat = conversationId(id, "customer-7");
    expect(await w.call("POST", "/sessions", { id: squat }, { as: w.person("usr_b") })).toMatchObject({ status: 201 });
    expect(error(await w.call("PUT", `/bots/${id}/conversations/customer-7`))).toEqual([409, "refused", "conversation_taken"]);
    expect(error(await w.call("POST", `/bots/${id}/conversations/customer-7/messages`, { text: "x" }))).toEqual([409, "refused", "conversation_taken"]);
  });

  it("takes messages until its inbox is full", async () => {
    const w = world();
    const { id } = await w.made();
    const say = () => w.call("POST", `/bots/${id}/conversations/busy/messages`, { text: "x" });
    await w.call("PUT", `/bots/${id}/conversations/busy`);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await say()).status);
    expect(statuses).toEqual([...Array(20).fill(202), 429]);
  });

  it("asks for a message again while the conversation's log has not heard whose it is", async () => {
    const w = world();
    const { id } = await w.made();
    const { sessionId } = (await w.call("PUT", `/bots/${id}/conversations/k`)).body;
    const logs = (env as unknown as { SESSION_LOG: DurableObjectNamespace<SessionLog> }).SESSION_LOG;
    const say = () => w.call("POST", `/bots/${id}/conversations/k/messages`, { text: "x" }, { idem: "k1" });
    // The copy its log holds says it is another's, as before a change of access reached it.
    const held = (await bindings.ORGS.getByName(w.org).access(sessionId))!;
    const log = logs.getByName(sessionId);
    await log.setAccess({ ...held, owner: "usr_z", audience: "member:usr_z", writers: [], readers: [], revision: held.revision + 1_000 });
    expect(await say()).toMatchObject({ status: 503, body: { error: { code: "unavailable", retryAfterMs: 1_000 } } });
    await log.setAccess({ ...held, revision: held.revision + 1_001 });
    expect((await say()).status).toBe(202);
  });

  it("does not take a message sent again from one who may not send it any more, nor once the bot has ended", async () => {
    const w = world();
    const other = w.person("usr_b");
    const { id } = await w.open();
    const { sessionId } = (await w.call("PUT", `/bots/${id}/conversations/k`)).body;
    const log = (env as unknown as { SESSION_LOG: DurableObjectNamespace<SessionLog> }).SESSION_LOG.getByName(sessionId);
    const held = (await bindings.ORGS.getByName(w.org).access(sessionId))!;
    await log.setAccess({ ...held, owner: "usr_z", audience: "member:usr_z", writers: [], readers: [], revision: held.revision + 1_000 });
    const say = (as: Principal) => w.call("POST", `/bots/${id}/conversations/k/messages`, { text: "x" }, { idem: "k1", as });
    expect([(await say(other)).status, (await say(w.person(ME))).status]).toEqual([503, 503]);
    // The log now takes anyone's, so only Org's word stands in the way.
    await log.setAccess({ ...held, revision: held.revision + 1_000_000 });
    await w.others(id, false);
    expect((await say(other)).status).toBe(404);
    await w.call("DELETE", `/bots/${id}`);
    expect(error(await say(w.person(ME)))).toEqual([409, "refused", "bot_ended"]);
    expect(await runInDurableObject(log, (_l, state) => sqlOf(state.storage).exec("SELECT id FROM inbox"))).toEqual([]);
  });

  it("is not found, to write in, by who sees the bot and not the conversation", async () => {
    const w = world();
    const other = w.person("usr_b");
    const { id } = await w.open();
    const { sessionId } = (await w.call("PUT", `/bots/${id}/conversations/k`)).body;
    await w.store((sql) => sql.exec("UPDATE session SET audience = ?, writers = ? WHERE id = ?", `member:${ME}`, JSON.stringify([`user:${ME}`]), sessionId));
    expect((await w.call("PUT", `/bots/${id}/conversations/k`, undefined, { as: other })).status).toBe(404);
    expect((await w.call("POST", `/bots/${id}/conversations/k/messages`, { text: "x" }, { as: other })).status).toBe(404);
    expect((await w.call("PUT", `/bots/${id}/conversations/k`)).status).toBe(200);
  });

  it("is handed up to the bot again after the runner's queue was full, by the real log", async () => {
    const w = world();
    const { id } = await w.made();
    const { sessionId } = (await w.call("PUT", `/bots/${id}/conversations/k`)).body;
    await w.store((sql) => event(sql, id, sessionId, "1", "message.sent", { text: "words" }));
    const log = (env as unknown as { SESSION_LOG: DurableObjectNamespace<SessionLog> }).SESSION_LOG.getByName(id);
    const handUp = () => runInDurableObject(bindings.ORGS.getByName(w.org), (org) => (org as unknown as { handUp(bot: string, now: boolean): Promise<void> }).handUp(id, true));
    const waiting = async () => ((await log.inbox()) as unknown as { entries: { id: string }[] }).entries.map((e) => e.id);
    const told = () => w.store((sql) => sql.exec<{ told: number | null }>("SELECT told FROM session WHERE id = ?", id)[0]!.told ?? 0);
    const before = await told();
    await handUp();
    const [entry] = await waiting();
    // Twice: each refusal is put away, and the same id is taken anew.
    for (let i = 0; i < 2; i++) {
      await log.delivered(entry!, { ok: false, code: "queue_full", message: "full" });
      await handUp();
      expect([await waiting(), await told()]).toEqual([[], before]);
      await handUp();
      expect(await waiting()).toEqual([entry]);
    }
    await log.delivered(entry!, { ok: true });
    await handUp();
    expect(await told()).toBeGreaterThan(before);
  });

  it("says of a message sent again that it was refused, also once that was dismissed", async () => {
    const w = world();
    const { id } = await w.made();
    const say = () => w.call("POST", `/bots/${id}/conversations/k/messages`, { text: "x" }, { idem: "k1" });
    const { sessionId, messageId } = (await say()).body;
    const log = (env as unknown as { SESSION_LOG: DurableObjectNamespace<SessionLog> }).SESSION_LOG.getByName(sessionId);
    await log.delivered(messageId, { ok: false, code: "unavailable", message: "The agent could not be started." });
    expect(error(await say())[1]).toBe("unavailable");
    await log.accept(w.person(ME), { id: "ds_1", kind: "dismiss", body: { entryId: messageId } });
    expect(error(await say())[1]).toBe("unavailable");
  });

  it("is listed by its last message, and after those when it has none", async () => {
    const w = world();
    const { id } = await w.made();
    const at: Record<string, string> = {};
    for (const key of ["old", "new", "none"]) at[key] = (await w.call("PUT", `/bots/${id}/conversations/${key}`)).body.sessionId;
    await w.store((sql) => {
      event(sql, id, at.new!, "n");
      event(sql, id, at.old!, "o");
      sql.exec("UPDATE bot_event SET at = 1000 WHERE key = 'o'");
      sql.exec("UPDATE session SET created_at = created_at + 1000 WHERE id = ?", at.none!);
    });
    const keys: string[] = [];
    for (let next: string | null = ""; next !== null; ) {
      const page: any = (await w.call("GET", `/bots/${id}/conversations?limit=1${next ? `&cursor=${next}` : ""}`)).body;
      keys.push(page.conversations[0].key);
      next = page.nextCursor;
    }
    expect(keys).toEqual(["new", "old", "none", `user:${ME}`]);
  });

  it("is where a person writes: the bot's own session refuses their turn", async () => {
    const w = world();
    const { id } = await w.made();
    const r = await w.call("POST", `/sessions/${id}/turns`, { input: "Hello" });
    expect([r.status, r.body.error?.reason]).toEqual([409, "use_conversation"]);
  });
});

describe("the feed", () => {
  it("is read on from a cursor and back from one; another bot's cursor starts it again", async () => {
    const w = world();
    const [a, b] = [await w.made({ name: "a" }), await w.made({ name: "b" })];
    const c = (await w.call("PUT", `/bots/${a.id}/conversations/k`)).body.sessionId;
    await w.store((sql) => {
      for (let i = 1; i <= 3; i++) event(sql, a.id, c, `${c}:1:${i}`, "message.sent", { text: `t${i}` });
      event(sql, a.id, a.id, `${a.id}:1:1`, "turn.silent");
      event(sql, b.id, b.id, `${b.id}:1:1`);
    });
    const read = (q: string) => w.call("GET", `/bots/${a.id}/events?${q}`);
    const texts = (r: Answer) => r.body.events.map((e: any) => e.data.text ?? e.type);
    const first = await read(`after=${a.cursor}&limit=2`);
    expect([texts(first), first.body.hasMore]).toEqual([["t1", "t2"], true]);
    const rest = await read(`after=${first.body.cursor}`);
    expect([texts(rest), rest.body.hasMore]).toEqual([["t3", "turn.silent"], false]);
    expect(rest.body.events.map((e: any) => e.conversation)).toEqual(["k", null]);
    expect((await read(`after=${rest.body.cursor}`)).body).toEqual({ events: [], cursor: rest.body.cursor, hasMore: false });
    expect(texts(await read(`before=${rest.body.cursor}&limit=2`))).toEqual(["turn.silent", "t3"]);
    expect(texts(await read("types=message.*&conversation=k"))).toEqual(["t1", "t2", "t3"]);
    expect(texts(await read("before=latest&limit=1&conversation=k"))).toEqual(["t3"]);
    expect(error(await read("before="))[1]).toBe("reset");
    const foreign = await read(`after=${b.cursor}`);
    expect(foreign).toMatchObject({ status: 409, body: { error: { code: "reset", cursor: expect.any(String) } } });
    expect((await read(`after=${foreign.body.error.cursor}`)).status).toBe(200);
    expect((await read(`after=${a.cursor}&before=${a.cursor}`)).status).toBe(400);
    for (const types of ["a,b%20c", "mess*", "a..b"]) expect([types, ...error(await read(`types=${types}`))]).toEqual([types, 400, "invalid_request", "types"]);
    expect(foreign.body.error.message).toMatch(/cursor is not of this bot's feed/);
  });
});

describe("what a reader of the bot sees beneath it", () => {
  it("is what they may read now: private work is not on the feed nor among the needs, in either direction", async () => {
    const w = world();
    const other = w.person("usr_b");
    const { id } = await w.open();
    const c = (await w.call("PUT", `/bots/${id}/conversations/k`)).body.sessionId;
    const work = (await w.call("POST", "/sessions", { parent: id })).body.session.id;
    await w.store((sql) => {
      sql.exec("UPDATE session SET audience = ?, writers = ? WHERE id = ?", `member:${ME}`, JSON.stringify([`user:${ME}`]), work);
      event(sql, id, c, "1", "message.sent", { text: "one" });
      event(sql, id, work, "2", "turn.failed", { text: "private" });
      event(sql, id, c, "3", "message.sent", { text: "two" });
    });
    const read = async (q: string, as?: Principal) => (await w.call("GET", `/bots/${id}/events?${q}`, undefined, as ? { as } : {})).body;
    const texts = (r: any) => r.events.map((e: any) => e.data.text);
    expect(texts(await read(""))).toEqual(["one", "private", "two"]);
    const first = await read("limit=1", other);
    expect([texts(first), first.hasMore]).toEqual([["one"], true]);
    const rest = await read(`limit=1&after=${first.cursor}`, other);
    expect([texts(rest), rest.hasMore]).toEqual([["two"], false]);
    expect(texts(await read("before=latest", other))).toEqual(["two", "one"]);
    const agent: Principal = { ...w.person(work), kind: "agent", via: "agent", session: work, scopes: ["work:read", "work:write"], audiences: [] };
    await runInDurableObject(bindings.ORGS.getByName(w.org), (org) => org.mutate(agent, { name: "thread.attention", args: { sid: work, what: "Private?" } } as never));
    expect((await w.call("GET", `/bots/${id}/needs`)).body.needs).toHaveLength(1);
    expect((await w.call("GET", `/bots/${id}/needs`, undefined, { as: other })).body.needs).toEqual([]);
  });

  it("ends with their access, by the bot's routes and by the conversation's session", async () => {
    const w = world();
    const other = w.person("usr_b");
    const { id } = await w.open();
    const { sessionId } = (await w.call("PUT", `/bots/${id}/conversations/me`, undefined, { as: other })).body;
    const paths = [`/bots/${id}`, `/bots/${id}/events`, `/bots/${id}/conversations/me`, `/sessions/${sessionId}`];
    const statuses = async () => Promise.all(paths.map(async (path) => (await w.call("GET", path, undefined, { as: other })).status));
    expect(await statuses()).toEqual([200, 200, 200, 200]);
    await w.others(id, false);
    expect(await statuses()).toEqual([404, 404, 404, 404]);
    expect((await w.call("POST", `/bots/${id}/conversations/me/messages`, { text: "x" }, { as: other })).status).toBe(404);
  });
});

describe("a need", () => {
  it("is listed with its conversation and answered once", async () => {
    const w = world();
    const { id } = await w.made();
    const c = (await w.call("PUT", `/bots/${id}/conversations/k`)).body.sessionId;
    const agent: Principal = { ...w.person(c), kind: "agent", via: "agent", session: c, scopes: ["work:read", "work:write"], audiences: [] };
    const asked = await runInDurableObject(bindings.ORGS.getByName(w.org), (org) => org.mutate(agent, { name: "thread.attention", args: { sid: c, what: "Send it?", options: [{ label: "Yes" }, { label: "No" }], recommend: 0 } } as never));
    expect(asked).not.toHaveProperty("error");
    // What the conversation started, beside it beneath the bot, asks for it.
    const work = (await w.call("POST", "/sessions", { parent: id })).body.session.id;
    await w.store((sql) => sql.exec("UPDATE session SET created_by = ? WHERE id = ?", `agent:${c}`, work));
    await runInDurableObject(bindings.ORGS.getByName(w.org), (org) => org.mutate({ ...agent, subject: work, session: work }, { name: "thread.attention", args: { sid: work, what: "Which one?" } } as never));
    const opened = (await w.call("GET", `/bots/${id}/events?types=need.*&conversation=k`)).body.events;
    expect(opened.map((e: any) => [e.data.need.what, e.data.need.conversation, e.sessionId])).toEqual([["Send it?", "k", c], ["Which one?", "k", work]]);
    const { needs } = (await w.call("GET", `/bots/${id}/needs?conversation=k`)).body;
    expect(needs).toMatchObject([{ sessionId: c, conversation: "k", what: "Send it?", options: [{ label: "Yes" }, { label: "No" }], recommend: 0, state: "open", answer: null }, { sessionId: work, conversation: "k" }]);
    expect((await w.call("GET", `/bots/${id}/needs?conversation=me`)).body.needs).toEqual([]);
    const answer = () => w.call("POST", `/bots/${id}/needs/${needs[0].id}/answer`, { option: 0 });
    expect(await answer()).toMatchObject({ status: 200, body: { state: "answered" } });
    expect(await answer()).toMatchObject({ status: 409, body: { error: { code: "refused", reason: "not_open", state: "answered" } } });
  });

  it("on the bot itself is not dismissed for an owner who left the organization", async () => {
    const w = world();
    const { id } = await w.open();
    const need = `nd_${id.slice(3)}`;
    await w.store((sql) => {
      sql.exec("INSERT INTO need (id, session_id, what, options, state, at_seq, created_at, version, audience) VALUES (?, ?, 'Go on?', ?, 'open', 0, ?, 1, 'org')", need, id, JSON.stringify([{ label: "Go on" }]), Date.now());
      sql.exec("INSERT INTO departed (member, at) VALUES (?, ?)", ME, Date.now());
    });
    expect(error(await w.call("POST", `/bots/${id}/needs/${need}/answer`, { option: 0 }, { as: w.person("usr_b") }))).toEqual([403, "forbidden", "owner_gone"]);
  });
});

describe("the Doc", () => {
  it("is written over the text it was read as, by the owner", async () => {
    const w = world();
    const { id, doc } = await w.open({ doc: "a\nb" });
    const put = (text: string, baseRev: number, as?: Principal) => w.call("PUT", `/bots/${id}/doc`, { text, baseRev }, as ? { as } : {});
    expect((await w.call("GET", `/bots/${id}/doc`)).body).toEqual({ text: "a\nb", rev: doc.rev, by: `user:${ME}`, at: expect.any(String) });
    expect(await put("a\nc", doc.rev)).toEqual({ status: 200, body: { rev: doc.rev + 1 } });
    expect(await put("z", doc.rev)).toMatchObject({ status: 409, body: { error: { code: "conflict", rev: doc.rev + 1, text: "a\nc" } } });
    expect(error(await put("z", doc.rev + 1, w.person("usr_b")))).toEqual([403, "forbidden", "owner_only"]);
  });

  it("keeps the author of each line that was not changed", () => {
    const old = [{ from: 0, to: 1, by: "user:a" }];
    expect(authored("one\ntwo\nthree", old, "zero\none\ntwo\n3", "user:b")).toEqual([{ from: 0, to: 1, by: "user:b" }, { from: 1, to: 2, by: "user:a" }, { from: 3, to: 4, by: "user:b" }]);
    expect(authored("one\ntwo", old, "two\none", "user:b")).toHaveLength(1);
  });

  it("gives nobody a line they did not write, however long the Doc: what cannot be told is refused", () => {
    const long = Array.from({ length: 2_001 }, (_, i) => `line ${i}`);
    const edited = ["first", ...long.slice(1, -1), "last"].join("\n");
    expect(authored(long.join("\n"), [{ from: 0, to: 2_001, by: "user:a" }], edited, "user:b")).toEqual([{ from: 0, to: 1, by: "user:b" }, { from: 1, to: 2_000, by: "user:a" }, { from: 2_000, to: 2_001, by: "user:b" }]);
    const many = Array.from({ length: 4_100 }, (_, i) => `line ${i}`);
    expect(authored(many.join("\n"), [], [...many].reverse().join("\n"), "user:b")).toBeNull();
    // Every other line changed: more spans than a Doc keeps.
    expect(authored(many.join("\n"), [{ from: 0, to: 4_100, by: "user:a" }], many.map((l, i) => (i % 2 ? l : `${l}!`)).join("\n"), "user:b")).toBeNull();
  });
});

describe("a Doc's save too large to tell its authors", () => {
  it("is refused, and the Doc is as it was", async () => {
    const w = world();
    const many = Array.from({ length: 4_100 }, (_, i) => `line ${i}`);
    const { id, doc } = await w.made({ doc: many.join("\n") });
    expect(error(await w.call("PUT", `/bots/${id}/doc`, { text: many.reverse().join("\n"), baseRev: doc.rev }))).toEqual([409, "refused", "too_many_changes"]);
    expect((await w.call("GET", `/bots/${id}/doc`)).body.rev).toBe(doc.rev);
  });
});

describe("what a bot has used", () => {
  const LINEAR: UsedEntry = { kind: "connection", id: "conn_1", operation: "call", label: "Linear as Dana" };
  const repo = (operation: "checkout" | "mint", label = "acme/api"): UsedEntry => ({ kind: "repository", id: "101", operation, label });
  const T = Date.parse("2027-01-01T00:00:00Z");

  it("is one row for each thing done with an entry, by it or beneath it, and nothing of a session beneath no bot", async () => {
    const w = world();
    const { id } = await w.made();
    const talk = (await w.call("PUT", `/bots/${id}/conversations/me`)).body.sessionId;
    const loose = (await w.call("POST", "/sessions", {})).body.session.id;
    await w.store((sql) => {
      recordUses(sql, T, id, [LINEAR]);
      recordUses(sql, T + 1, talk, [repo("mint")]);
      recordUses(sql, T + 2, talk, [repo("checkout")]);
      recordUses(sql, T + 3, loose, [{ ...LINEAR, id: "conn_2" }]);
      // Again within the window: no write. After it, under the name the repository has since been given.
      recordUses(sql, T + USE_FRESH_MS - 1, talk, [LINEAR]);
      recordUses(sql, T + 2 * USE_FRESH_MS, talk, [repo("checkout", "acme/core")]);
    });
    const at = (ms: number) => new Date(ms).toISOString();
    expect(await w.call("GET", `/bots/${id}/uses`)).toEqual({ status: 200, body: {
      uses: [
        { kind: "repository", id: "101", label: "acme/core", operation: "checkout", first: at(T + 2), last: at(T + 2 * USE_FRESH_MS), suggested: true },
        { kind: "repository", id: "101", label: "acme/api", operation: "mint", first: at(T + 1), last: at(T + 1), suggested: false },
        { kind: "connection", id: "conn_1", label: "Linear as Dana", operation: "call", first: at(T), last: at(T), suggested: false },
      ],
      nextCursor: null,
      observedSince: expect.any(String),
    } });
    expect(await w.store((sql) => sql.exec("SELECT COUNT(*) AS n FROM bot_use"))).toEqual([{ n: 3 }]);
  });

  it("has a connection's successful calls from the edge, written once for a session that calls in a loop", async () => {
    const w = world();
    const { id } = await w.made();
    const connection = { id: "conn_9", label: "linear", displayName: "Dana" } as Connection;
    const as = { accountId: w.org, sessionKey: id } as RequestIdentity;
    const told = vi.spyOn(bindings.ORGS, "getByName");
    for (let i = 0; i < 5; i++) await connectionCallSucceeded(env, as, { service: "linear", connection });
    expect(told).toHaveBeenCalledTimes(1);
    told.mockRestore();
    expect((await w.call("GET", `/bots/${id}/uses`)).body.uses).toMatchObject([{ kind: "connection", id: "conn_9", operation: "call", label: "Linear as Dana" }]);
    await connectionCallSucceeded(env, as, { service: "Test Tracker", connection: { id: "con_1", label: "Test Tracker" } });
    expect((await w.call("GET", `/bots/${id}/uses`)).body.uses.map((u: any) => u.label).sort()).toEqual(["Linear as Dana", "Test Tracker"]);
  });

  it("is read in pages, whole when several were last used at once", async () => {
    const w = world();
    const { id } = await w.made();
    const ids = ["a", "b", "c", "d", "e"];
    await w.store((sql) => recordUses(sql, T, id, ids.map((c) => ({ ...LINEAR, id: c }))));
    const seen: string[] = [];
    let next = "";
    do {
      const { body } = await w.call("GET", `/bots/${id}/uses?limit=2${next && `&cursor=${next}`}`);
      seen.push(...body.uses.map((u: any) => u.id));
      next = body.nextCursor ?? "";
    } while (next);
    expect(seen.sort()).toEqual(ids);
    expect(error(await w.call("GET", `/bots/${id}/uses?cursor=other`))).toEqual([400, "invalid_cursor", undefined]);
  });

  it("is its owner's to read: to anyone else there is no such bot", async () => {
    const w = world();
    const { id } = await w.made();
    await w.store((sql) => recordUses(sql, T, id, [LINEAR]));
    expect(await w.call("GET", `/bots/${id}/uses`, undefined, { as: w.person("usr_b") })).toMatchObject({ status: 404 });
  });
});

describe("tell", () => {
  it("reaches the bot itself, as a turn no person sent, in a line that holds nothing else owed it", async () => {
    const w = world();
    const { id } = await w.made();
    const told = await w.call("POST", `/bots/${id}/tell`, { text: "Deployed" });
    expect(told).toMatchObject({ status: 202, body: { turnId: expect.stringMatching(/^tn_/) } });
    const log = (env as unknown as { SESSION_LOG: DurableObjectNamespace<SessionLog> }).SESSION_LOG.getByName(id);
    await vi.waitFor(async () => {
      const entry = await runInDurableObject(log, (_log, state) => sqlOf(state.storage).exec<{ body: string; by: string }>("SELECT * FROM inbox WHERE id = ?", told.body.turnId)[0]);
      expect(JSON.stringify(entry)).toContain("Deployed");
      expect(JSON.stringify(entry)).toContain("not by a person");
      expect(JSON.stringify(entry)).not.toContain(ME);
    }, 10_000);
  });

  it("is refused while the bot has as much waiting as it takes, not counting what was refused", async () => {
    const w = world();
    const { id } = await w.made();
    const tell = () => w.call("POST", `/bots/${id}/tell`, { text: "x" });
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push((await tell()).body.turnId);
    const waiting = () => w.store((sql) => (JSON.parse(sql.exec<{ summary: string }>("SELECT summary FROM session WHERE id = ?", id)[0]!.summary).inbox as { error: string | null }[]).filter((e) => e.error === null).length);
    await vi.waitFor(async () => expect(await waiting()).toBe(20), 10_000);
    expect(error(await tell()).slice(0, 2)).toEqual([429, "inbox_full"]);
    const log = (env as unknown as { SESSION_LOG: DurableObjectNamespace<SessionLog> }).SESSION_LOG.getByName(id);
    await log.delivered(ids[0]!, { ok: false, code: "unavailable", message: "The agent could not be started." });
    await vi.waitFor(async () => expect(await waiting()).toBe(19), 10_000);
    expect((await tell()).status).toBe(202);
  });
});
