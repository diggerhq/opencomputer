import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { spansAfter } from "../src/actors/org/mutations/doc.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { RequestIdentity } from "../src/edge/auth.js";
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
  return { org, person, call, store, made };
}

const error = (r: Answer) => [r.status, r.body.error.code, r.body.error.reason ?? r.body.error.field];
const event = (sql: Sql, bot: string, session: string, key: string, type = "message.sent", data: object = {}) =>
  sql.exec("INSERT INTO bot_event (bot, key, type, session_id, data, at) VALUES (?, ?, ?, ?, ?, ?)", bot, key, type, session, JSON.stringify(data), Date.now());

describe("a bot", () => {
  it("is made, talked to and read in three calls, and nothing says how it works inside", async () => {
    const w = world();
    const bot = await w.made({ name: "Support", doc: "Answers customers.\n\nBe brief." });
    expect(bot).toEqual({ id: expect.stringMatching(/^cs_/), name: "Support", summary: null, doc: { rev: 1, at: expect.any(String) }, cursor: expect.any(String), createdAt: expect.any(String), lastActiveAt: expect.anything() });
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

  it("is made nowhere else: a session takes no `bot`", async () => {
    const w = world();
    expect(error(await w.call("POST", "/sessions", { bot: true }))).toEqual([400, "invalid_request", "bot"]);
    const s = (await w.call("POST", "/sessions", {})).body.session.id;
    expect(error(await w.call("PATCH", `/sessions/${s}`, { bot: true }))).toEqual([400, "invalid_request", "bot"]);
  });

  it("is changed and ended by its owner, and gone to every call then but the repeat", async () => {
    const w = world();
    const bot = await w.made({ name: "One", access: { mode: "org" } });
    const other = w.person("usr_b");
    expect(await w.call("PATCH", `/bots/${bot.id}`, { name: "Two", metadata: { a: "b" } })).toMatchObject({ status: 200, body: { name: "Two" } });
    expect(error(await w.call("PATCH", `/bots/${bot.id}`, { name: "Mine" }, { as: other }))).toEqual([403, "forbidden", "owner_only"]);
    expect(error(await w.call("PATCH", `/bots/${bot.id}`, {}))[0]).toBe(400);
    expect(error(await w.call("PATCH", `/bots/${bot.id}`, { archived: true }))).toEqual([400, "invalid_request", "archived"]);
    expect(error(await w.call("PATCH", `/bots/${bot.id}`, { model: "no-such" }))[1]).toBe("unsupported_model");
    expect(error(await w.call("DELETE", `/bots/${bot.id}`, undefined, { as: other }))).toEqual([403, "forbidden", "owner_only"]);
    expect(await w.call("DELETE", `/bots/${bot.id}`)).toEqual({ status: 204, body: null });
    expect(await w.call("DELETE", `/bots/${bot.id}`)).toEqual({ status: 204, body: null });
    expect(error(await w.call("GET", `/bots/${bot.id}`))[1]).toBe("not_found");
    expect((await w.call("GET", "/bots")).body).toEqual({ bots: [], nextCursor: null });
  });

  it("is not found by who may not see it, on every route", async () => {
    const w = world();
    const bot = await w.made({ access: { mode: "owner" } });
    const plain = (await w.call("POST", "/sessions", {})).body.session.id;
    const routes: [string, string, object?][] = [
      ["GET", ""], ["PATCH", "", { name: "x" }], ["DELETE", ""], ["POST", "/conversations/a/messages", { text: "x" }], ["GET", "/conversations"], ["GET", "/conversations/a"], ["PUT", "/conversations/a"],
      ["GET", "/events"], ["GET", "/needs"], ["POST", "/needs/nd_0000000000000000/answer", { text: "x" }], ["GET", "/doc"], ["PUT", "/doc", { text: "x", baseRev: 0 }], ["POST", "/tell", { text: "x" }],
    ];
    for (const [method, path, body] of routes) {
      expect([method, path, ...error(await w.call(method, `/bots/${bot.id}${path}`, body, { as: w.person("usr_b") })).slice(0, 2)]).toEqual([method, path, 404, "not_found"]);
      expect([method, path, ...error(await w.call(method, `/bots/${plain}${path}`, body)).slice(0, 2)]).toEqual([method, path, 404, "not_found"]);
      expect((await w.call(method, `/bots/nonsense${path}`, body)).status).toBe(404);
    }
  });

  it("lists by page, the latest first", async () => {
    const w = world();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await w.made({ name: `b${i}` })).id);
    const first = (await w.call("GET", "/bots?limit=2")).body;
    const rest = (await w.call("GET", `/bots?limit=2&cursor=${first.nextCursor}`)).body;
    expect([...first.bots, ...rest.bots].map((b: { id: string }) => b.id).sort()).toEqual([...ids].sort());
    expect(rest.nextCursor).toBeNull();
    expect((await w.call("GET", "/bots?limit=0")).status).toBe(400);
    expect(error(await w.call("GET", "/bots?cursor=x"))[1]).toBe("invalid_cursor");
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

  it("names what is wrong", async () => {
    const w = world();
    const { id } = await w.made();
    for (const [method, path, body, field] of [
      ["POST", "/bots", { input: "x" }, "input"],
      ["POST", "/bots", { name: "" }, "name"],
      ["POST", "/bots", { doc: "x".repeat(200_001) }, "doc"],
      ["POST", `/bots/${id}/tell`, { text: "" }, "text"],
      ["POST", `/bots/${id}/conversations/a/messages`, { text: "x".repeat(100_001) }, "text"],
      ["POST", `/bots/${id}/conversations/a/messages`, { text: "x", ifBusy: "steer" }, "ifBusy"],
      ["PUT", `/bots/${id}/doc`, { text: "x" }, "baseRev"],
      ["POST", `/bots/${id}/needs/nd_0000000000000000/answer`, { option: -1 }, "option"],
    ] as const) expect([path, ...error(await w.call(method, path, body))]).toEqual([path, 400, "invalid_request", field]);
  });
});

describe("a conversation", () => {
  it("has the caller's key: `me`, or one of the client's own, whose case is kept", async () => {
    const w = world();
    const { id } = await w.made({ access: { mode: "org" } });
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

  it("takes messages until its inbox is full", async () => {
    const w = world();
    const { id } = await w.made();
    const say = () => w.call("POST", `/bots/${id}/conversations/busy/messages`, { text: "x" });
    await w.call("PUT", `/bots/${id}/conversations/busy`);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await say()).status);
    expect(statuses).toEqual([...Array(20).fill(202), 429]);
  });

  // The log does not keep `bot` with the access it holds yet (slice A): `fails` comes off with that.
  it.fails("is where a person writes: the bot's own session refuses their turn", async () => {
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
    expect(texts(await read(`before=${rest.body.cursor}&limit=2`))).toEqual(["t3", "t2"]);
    expect(texts(await read("types=message.*&conversation=k"))).toEqual(["t1", "t2", "t3"]);
    const foreign = await read(`after=${b.cursor}`);
    expect(foreign).toMatchObject({ status: 409, body: { error: { code: "reset", cursor: expect.any(String) } } });
    expect((await read(`after=${foreign.body.error.cursor}`)).status).toBe(200);
    expect((await read(`after=${a.cursor}&before=${a.cursor}`)).status).toBe(400);
    expect(error(await read("types=a,b%20c"))[2]).toBe("types");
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
    const { needs } = (await w.call("GET", `/bots/${id}/needs?conversation=k`)).body;
    expect(needs).toMatchObject([{ sessionId: c, conversation: "k", what: "Send it?", options: [{ label: "Yes" }, { label: "No" }], recommend: 0, state: "open", answer: null }]);
    expect((await w.call("GET", `/bots/${id}/needs?conversation=me`)).body.needs).toEqual([]);
    const answer = () => w.call("POST", `/bots/${id}/needs/${needs[0].id}/answer`, { option: 0 });
    expect(await answer()).toMatchObject({ status: 200, body: { state: "answered" } });
    expect(await answer()).toMatchObject({ status: 409, body: { error: { code: "refused", reason: "not_open", state: "answered" } } });
  });
});

describe("the Doc", () => {
  it("is written over the text it was read as, by the owner", async () => {
    const w = world();
    const { id, doc } = await w.made({ doc: "a\nb", access: { mode: "org" } });
    const put = (text: string, baseRev: number, as?: Principal) => w.call("PUT", `/bots/${id}/doc`, { text, baseRev }, as ? { as } : {});
    expect((await w.call("GET", `/bots/${id}/doc`)).body).toEqual({ text: "a\nb", rev: doc.rev, by: `user:${ME}`, at: expect.any(String) });
    expect(await put("a\nc", doc.rev)).toEqual({ status: 200, body: { rev: doc.rev + 1 } });
    expect(await put("z", doc.rev)).toMatchObject({ status: 409, body: { error: { code: "conflict", rev: doc.rev + 1, text: "a\nc" } } });
    expect(error(await put("z", doc.rev + 1, w.person("usr_b")))).toEqual([403, "forbidden", "owner_only"]);
  });

  it("keeps the author of each line that was not changed", () => {
    const old = [{ from: 0, to: 1, by: "user:a" }];
    expect(spansAfter("one\ntwo\nthree", old, "zero\none\ntwo\n3", "user:b")).toEqual([{ from: 0, to: 1, by: "user:b" }, { from: 1, to: 2, by: "user:a" }, { from: 3, to: 4, by: "user:b" }]);
    expect(spansAfter("one\ntwo", old, "two\none", "user:b")).toHaveLength(1);
  });
});

describe("tell", () => {
  it("reaches the bot itself, as a turn no person sent", async () => {
    const w = world();
    const { id } = await w.made();
    expect(await w.call("POST", `/bots/${id}/tell`, { text: "Deployed" })).toMatchObject({ status: 202, body: { turnId: expect.stringMatching(/^tn_/) } });
  });
});
