import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { BotAudience, BotProposal } from "../src/api-objects/bot.js";
import type { Principal } from "../src/auth/principal.js";
import { ComputerSessionsApi } from "../src/actors/computer/session-drain.js";
import { accessOf } from "../src/actors/org/access.js";
import { conversationId } from "../src/actors/org/conversations.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { addNeed, readNeed } from "../src/actors/org/needs.js";
import { readSession } from "../src/actors/org/records.js";
import { transact } from "../src/actors/org/tx.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { routeComputerApi } from "../src/http/api/dispatch.js";
import { open, publish, setAudience } from "./published-bot.js";
import { keyed } from "./session-key.js";

/**
 * A conversation of a published bot is read by its person and the bot's owner and written by its person; all else of the
 * bot is its owner's alone (design 031 2, guarantee 8). Permissions: a mistake here shows one member's chat to another,
 * or lets the owner speak as them. From the request to the stored rows: the real route, Org and SessionLog.
 */

const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject> };
vi.setConfig({ testTimeout: 30_000 });

const [ANA, BEN, CAT] = ["usr_a", "usr_b", "usr_c"];
let orgs = 0;

/** A published bot of Ana's, open to `audience`, in an organization of its own. */
async function world(audience: BotAudience = "org") {
  const n = ++orgs;
  const org = `org_speakers${n}`;
  // A session's log is named by its id alone, so no two organizations here may have the same.
  const [BOT, WORK] = [`cs_0000000000${String(n).padStart(2, "0")}0e01`, `cs_0000000000${String(n).padStart(2, "0")}0e02`];
  const person = (subject: string): Principal => ({ org, subject, kind: "key", via: "api", scopes: ["sessions:read", "sessions:write", "work:read", "work:write"], audiences: ["org", `member:${subject}`], admin: false, credential: { id: "key_1", expiresAt: null } });
  const agent = (id: string): Principal => ({ ...person(ANA!), subject: id, kind: "agent", via: "agent", audiences: [], session: id });
  const call = async (as: string, method: string, path: string, body?: unknown, idem?: string): Promise<{ status: number; body: any }> => {
    const url = new URL(`https://blue.test/v1/computer${path}`);
    const identity = { kind: "user", userId: "user_1", accountId: org, organizationId: org, ocPrincipal: person(as) } as RequestIdentity;
    const request = new Request(url, { method, headers: { "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await routeComputerApi(request, env as never, identity, org, { computerApi: vi.fn() } as never, url.pathname.slice("/v1/computer".length));
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const stub = bindings.ORGS.getByName(org);
  // An organization's store is made at its first call.
  await stub.listBots(person(ANA!), {});
  const store = <T>(fn: (sql: Sql) => T): Promise<T> => runInDurableObject(stub, (_i, state) => fn(sqlOf(state.storage)));
  await store((sql) => {
    publish(sql, BOT, org, null, audience);
    open(sql, BOT);
  });
  const say = (as: string, key = "me", text = "Hello") => call(as, "POST", `/bots/${BOT}/conversations/${key}/messages`, { text });
  const need = (sid: string) => store((sql) => transact(sql, Date.now(), (tx) => addNeed(tx, { sessionId: sid, what: "Which one?", options: [{ label: "This" }], recommend: null, holds: null })));
  const mutate = async (as: Principal, name: string, args: object): Promise<any> => {
    const r = (await stub.mutate(as, { name, args, idem: `m${Math.random()}` })) as { error?: unknown };
    return r.error ?? r;
  };
  /** By the key of session `id`, through the whole gateway. */
  const byKey = async (id: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const headers = { "x-opencomputer-agent-token": await keyed(org, id), "x-opencomputer-surface": "api", "content-type": "application/json", "idempotency-key": `k${Math.random()}` };
    const res = await SELF.fetch(`https://managedagents.test/v1/computer${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { BOT, WORK, stub, person, agent, call, byKey, store, say, need, mutate };
}

const error = (r: { status: number; body: any }) => [r.status, r.body?.error?.code, r.body?.error?.reason ?? r.body?.error?.field];
const keys = (r: { body: any }) => r.body.conversations.map((c: { key: string }) => c.key).sort();

describe("a conversation of a published bot", () => {
  it("is read by its person and the owner, written by its person alone, and is not there for a third", async () => {
    const { BOT, stub, person, call, say, store } = await world();
    const mine = (await say(BEN!)).body.sessionId as string;
    expect(mine).toBe(conversationId(BOT, "user:usr_b"));
    expect(await store((sql) => [readSession(sql, mine)!.audience, JSON.parse(readSession(sql, mine)!.writers)])).toEqual(["member:usr_a", ["user:usr_b"]]);

    for (const who of [ANA!, BEN!]) {
      expect((await call(who, "GET", `/bots/${BOT}/conversations/user:usr_b`)).body).toMatchObject({ key: "user:usr_b", sessionId: mine });
      expect((await call(who, "GET", `/sessions/${mine}`)).status).toBe(200);
    }
    expect((await call(CAT!, "GET", `/bots/${BOT}/conversations/user:usr_b`)).status).toBe(404);
    expect((await call(CAT!, "GET", `/sessions/${mine}`)).status).toBe(404);

    // The owner reads it and does not speak in it, by the session's own route as well (which answers a reader who may
    // not write as if it were not there); nor do they let others.
    expect((await call(BEN!, "POST", `/sessions/${mine}/turns`, { input: "Again" })).status).toBeLessThan(300);
    expect((await call(ANA!, "POST", `/sessions/${mine}/turns`, { input: "As Ben" })).status).toBe(404);
    expect((await call(CAT!, "POST", `/sessions/${mine}/turns`, { input: "x" })).status).toBe(404);
    expect(await stub.mutate(person(ANA!), { name: "thread.writers", args: { sid: mine, writers: "members" }, idem: "w" })).toMatchObject({ error: { reason: "bot_access" } });
  });

  it("is each member's own list, feed and needs; the owner has all of them", async () => {
    const { BOT, call, say, need } = await world();
    const ids = [(await say(BEN!)).body.sessionId, (await say(CAT!)).body.sessionId] as string[];
    const asked = await need(ids[0]!);
    await need(ids[1]!);
    await need(BOT);

    expect(keys(await call(BEN!, "GET", `/bots/${BOT}/conversations`))).toEqual(["user:usr_b"]);
    expect(keys(await call(ANA!, "GET", `/bots/${BOT}/conversations`))).toEqual(["user:usr_a", "user:usr_b", "user:usr_c"]);
    const needs = (await call(BEN!, "GET", `/bots/${BOT}/needs`)).body.needs;
    expect(needs.map((n: any) => n.id)).toEqual([asked]);
    expect((await call(ANA!, "GET", `/bots/${BOT}/needs`)).body.needs).toHaveLength(3);
    const seen = (await call(BEN!, "GET", `/bots/${BOT}/events`)).body.events;
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen.map((e: any) => e.sessionId))).toEqual(new Set([ids[0]]));

    expect((await call(CAT!, "POST", `/bots/${BOT}/needs/${asked}/answer`, { option: 0 })).status).toBe(404);
    expect((await call(ANA!, "POST", `/bots/${BOT}/needs/${asked}/answer`, { option: 0 })).status).toBe(404);
    expect((await call(BEN!, "POST", `/bots/${BOT}/needs/${asked}/answer`, { option: 0 })).status).toBe(200);
  });

  it("asks its person: what its agent asks reaches them and not the owner, whose place says nothing waits; they alone set it aside", async () => {
    const { BOT, stub, person, agent, say, store, mutate } = await world();
    const mine = (await say(BEN!)).body.sessionId as string;
    const ask = async (what: string) => (await mutate(agent(mine), "thread.attention", { sid: mine, what })).value.needId as string;
    const told = async (who: string, legacy = false) => ((await stub.feed(person(who), { legacy })) as any).rows as any[];
    const first = await ask("Which release?");

    expect(await store((sql) => [readNeed(sql, first)!.audience, sql.exec("SELECT audience FROM occurrence WHERE kind = 'thread.attention' AND session_id = ?", mine)])).toEqual(["member:usr_b", [{ audience: "member:usr_b" }]]);
    const needs = async (who: string) => (await told(who)).filter((r) => r.kind === "need").map((r) => r.id);
    expect([await needs(BEN!), await needs(ANA!), await needs(CAT!)]).toEqual([[first], [], []]);
    expect((await told(ANA!, true)).filter((r) => r.attention)).toEqual([]);

    // The bot's own needs are its owner's.
    await store((sql) => transact(sql, Date.now(), (tx) => addNeed(tx, { sessionId: BOT, what: "Owner?", options: null, recommend: null, holds: null })));
    expect([(await needs(BEN!)).length, (await needs(ANA!)).length]).toEqual([1, 1]);

    for (const who of [ANA!, CAT!]) expect(await mutate(person(who), "page.dismiss", { sid: mine, needId: first })).toMatchObject({ code: "not_found" });
    const { op } = await mutate(person(BEN!), "page.dismiss", { sid: mine, needId: first }).then((r) => r.value);
    expect(await store((sql) => readNeed(sql, first)!.state)).not.toBe("open");
    expect(await mutate(person(ANA!), "undo", { opId: op })).toHaveProperty("code");
    await mutate(person(BEN!), "undo", { opId: op });
    expect(await store((sql) => readNeed(sql, first)!.state)).toBe("open");
  });

  it("is its person's to name and keep, and no longer once they may not talk to the bot; its owner stops what it does, and no more", async () => {
    const { BOT, person, call, say, store, mutate } = await world();
    const mine = (await say(BEN!)).body.sessionId as string;
    const title = () => store((sql) => readSession(sql, mine)!.title);
    const refused = async (who: string, code: string) => {
      expect(await mutate(person(who), "thread.rename", { sid: mine, title: "Theirs" })).toMatchObject({ code });
      expect(await mutate(person(who), "thread.keep", { sid: mine, keep: true })).toMatchObject({ code });
      for (const patch of [{ title: "Theirs" }, { metadata: { a: "b" } }]) expect(error(await call(who, "PATCH", `/sessions/${mine}`, patch))).toEqual([403, "forbidden", "speaker_only"]);
    };
    await refused(ANA!, "not_found");
    expect((await call(CAT!, "PATCH", `/sessions/${mine}`, { title: "Theirs" })).status).toBe(404);

    expect(await mutate(person(BEN!), "thread.rename", { sid: mine, title: "Releases" })).not.toHaveProperty("code");
    expect(await mutate(person(BEN!), "thread.keep", { sid: mine, keep: true })).not.toHaveProperty("code");
    expect(await title()).toBe("Releases");
    expect((await call(BEN!, "PATCH", `/sessions/${mine}`, { title: "3.11", metadata: { a: "b" } })).status).toBe(200);
    expect(await title()).toBe("3.11");

    const stop = async (who: string) => (await call(who, "POST", `/sessions/${mine}/interrupt`, {})).status;
    expect([(await stop(ANA!)) < 300, (await stop(BEN!)) < 300, await stop(CAT!)]).toEqual([true, true, 404]);

    await store((sql) => setAudience(sql, BOT, { people: [CAT!] }));
    await refused(BEN!, "not_found");
    expect(await title()).toBe("3.11");
  });

  it("under a client's key is its member's: the same key of two members is two conversations, each called as it was", async () => {
    const { BOT, call, say, need } = await world();
    const ben = (await say(BEN!, "ticket-1")).body;
    const cat = (await say(CAT!, "ticket-1")).body;
    expect(ben.sessionId).not.toBe(cat.sessionId);
    expect([ben.conversation, cat.conversation]).toEqual(["ticket-1", "ticket-1"]);
    expect((await call(BEN!, "GET", `/bots/${BOT}/conversations/ticket-1`)).body).toMatchObject({ key: "ticket-1", sessionId: ben.sessionId });
    expect((await call(BEN!, "PUT", `/bots/${BOT}/conversations/ticket-1`)).body).toMatchObject({ key: "ticket-1", sessionId: ben.sessionId });
    await need(ben.sessionId);
    const events = (await call(BEN!, "GET", `/bots/${BOT}/events?conversation=ticket-1`)).body.events;
    expect(events.length).toBeGreaterThan(0);
    expect(new Set(events.map((e: any) => e.conversation))).toEqual(new Set(["ticket-1"]));
    // To the owner each is named with whose it is, and that name finds it.
    expect(keys(await call(ANA!, "GET", `/bots/${BOT}/conversations`))).toEqual(["user:usr_a", "user:usr_b:ticket-1", "user:usr_c:ticket-1"]);
    expect((await call(ANA!, "GET", `/bots/${BOT}/conversations/user:usr_b:ticket-1`)).body).toMatchObject({ sessionId: ben.sessionId });
    expect((await call(CAT!, "GET", `/bots/${BOT}/conversations/user:usr_b:ticket-1`)).status).toBe(404);
  });
});

describe("who may talk to it", () => {
  it("is whom the audience names; anyone else is told there is no such bot", async () => {
    const { BOT, call, say } = await world({ people: [BEN!] });
    expect((await say(BEN!)).status).toBe(202);
    expect((await say(ANA!)).status).toBe(202);
    expect((await say(CAT!)).status).toBe(404);
    for (const path of ["conversations", "events", "needs", "conversations/me"]) expect((await call(CAT!, "GET", `/bots/${BOT}/${path}`)).status).toBe(404);
  });

  it("one taken out reads what was said, says no more, and is asked nothing; put back, they speak again", async () => {
    const { BOT, stub, person, call, say, store, need } = await world();
    const sent = await call(BEN!, "POST", `/bots/${BOT}/conversations/me/messages`, { text: "Hello" }, "once");
    const mine = sent.body.sessionId as string;
    const asked = await need(mine);
    await store((sql) => setAudience(sql, BOT, { people: [CAT!] }));

    expect((await call(BEN!, "GET", `/bots/${BOT}/conversations/me`)).status).toBe(200);
    expect((await call(BEN!, "GET", `/bots/${BOT}/events`)).status).toBe(200);
    expect(error(await say(BEN!))).toEqual([409, "refused", "not_in_audience"]);
    expect(error(await say(BEN!, "another"))).toEqual([409, "refused", "not_in_audience"]);
    // A message sent before is not sent on again.
    expect(error(await call(BEN!, "POST", `/bots/${BOT}/conversations/me/messages`, { text: "Hello" }, "once"))).toEqual([409, "refused", "not_in_audience"]);
    expect(await store((sql) => [readNeed(sql, asked)!.state, accessOf(sql, mine)!.closed])).toEqual(["withdrawn", "not_in_audience"]);

    // A need its agent raised as they left: the answer is refused with the need still open.
    const late = await need(mine);
    expect(await stub.mutate(person(BEN!), { name: "need.answer", args: { needId: late, option: 0 }, idem: "late" })).toMatchObject({ error: { reason: "not_in_audience" } });
    expect(await store((sql) => readNeed(sql, late)!.state)).toBe("open");

    await store((sql) => setAudience(sql, BOT, "org"));
    expect((await say(BEN!)).status).toBe(202);
  });
});

describe("the rest of a published bot", () => {
  it("is its owner's: the bot's own thread, its Doc, its work, its computer", async () => {
    const { BOT, WORK, stub, person, agent, call, say, store, mutate } = await world();
    const mine = (await say(BEN!)).body.sessionId as string;
    expect(await stub.createSession(agent(mine), { id: WORK, input: "Look" })).toMatchObject({ ok: true });

    for (const sid of [BOT, WORK]) {
      expect((await call(BEN!, "GET", `/sessions/${sid}`)).status).toBe(404);
      expect((await call(ANA!, "GET", `/sessions/${sid}`)).status).toBe(200);
      expect(await stub.thread(person(BEN!), sid)).toBeNull();
    }
    // By the conversation's id as well, which names the bot's Doc and its schedules.
    for (const sid of [BOT, WORK, mine]) expect(await stub.doc(person(BEN!), sid)).toBeNull();
    expect(await stub.doc(person(ANA!), mine)).toMatchObject({ kind: "doc" });
    expect(await mutate(person(BEN!), "schedule.set", { sid: mine, when: { type: "cron", cron: "0 9 * * *", timezone: "UTC" }, input: "Check", action: { type: "session" } })).toMatchObject({ code: "not_found" });
    expect((await call(BEN!, "GET", `/bots/${BOT}/doc`)).status).toBe(404);
    expect((await call(BEN!, "POST", `/bots/${BOT}/tell`, { text: "x" })).status).toBe(404);

    // Nor does the owner open what it works on to others.
    expect(await mutate(person(ANA!), "thread.writers", { sid: WORK, writers: "members" })).toMatchObject({ reason: "bot_access" });
    expect(error(await call(ANA!, "PATCH", `/sessions/${WORK}`, { access: { mode: "org" } }))).toEqual([409, "refused", "bot_access"]);

    // A terminal and the files are had by the people a session's access names on its computer: here nobody but the owner.
    const access = (await store((sql) => accessOf(sql, mine)))!;
    expect(access.writers).toContain("user:usr_b");
    const send = vi.fn();
    ComputerSessionsApi.prototype.setAccess.call({ v4Host: () => true, deps: { send } } as never, mine, access, []);
    expect(send).toHaveBeenCalledWith({ t: "access", access: { sessionId: mine, owner: "usr_a", members: [] } });
  });

  it("is not deleted: marked Done it takes no message, and what was said keeps its readers", async () => {
    const { BOT, call, say, store, person, mutate } = await world();
    await say(BEN!);
    expect(error(await call(ANA!, "DELETE", `/bots/${BOT}`))).toEqual([409, "refused", "published"]);
    expect(await mutate(person(ANA!), "thread.delete", { sid: BOT, threads: "delete" })).toMatchObject({ reason: "published" });
    expect(await store((sql) => readSession(sql, BOT)!.done_at)).toBeNull();

    expect(await mutate(person(ANA!), "thread.done", { sid: BOT })).not.toMatchObject({ code: expect.anything() });
    expect(error(await say(BEN!))).toEqual([409, "refused", "bot_ended"]);
    expect((await call(BEN!, "GET", `/bots/${BOT}/conversations/me`)).status).toBe(200);
    expect((await call(CAT!, "GET", `/bots/${BOT}/conversations/user:usr_b`)).status).toBe(404);
  });
});

describe("the keys of a published bot's sessions, among themselves", () => {
  it("change its Doc by no one's hand but the owner's: the bot's own offers the change to them, the others may not", async () => {
    const { BOT, WORK, stub, person, agent, byKey, store, say, mutate } = await world();
    const talk = (await say(BEN!)).body.sessionId as string;
    expect(await stub.createSession(agent(BOT), { id: WORK, input: "Look" })).toMatchObject({ ok: true });
    const doc = async () => (await byKey(BOT, "GET", `/work/threads/${BOT}/doc`)).body.doc;
    const offers = () => store((sql) => sql.exec<any>("SELECT id, kind, target, what, state FROM proposal ORDER BY rowid"));
    const save = (as: string, sid: string, baseRev: number, text: string) => byKey(as, "PUT", `/work/threads/${sid}/doc`, { baseRev, text });

    for (const as of [talk, WORK]) {
      expect(error(await save(as, as, 0, "Anyone may deploy."))).toEqual([409, "refused", "doc_read_only"]);
      expect((await save(as, BOT, 0, "Anyone may deploy.")).status).toBe(404);
    }
    expect(await offers()).toEqual([]);

    // An empty Doc, which holds no line of a person's. Said again, as at each renewal, it is the offer that waits already.
    for (let i = 0; i < 2; i++) expect(error(await save(BOT, BOT, 0, "Releases go out on Monday."))).toEqual([409, "refused", "proposed"]);
    expect(await offers()).toHaveLength(1);
    expect(await doc()).toMatchObject({ rev: 0, text: "" });
    const [offer] = await offers();
    expect(offer).toMatchObject({ kind: "edit", target: BOT, what: "A change to the Doc", state: "open" });
    expect(await mutate(person(BEN!), "proposal.accept", { proposalId: offer.id })).toHaveProperty("code");
    expect(await mutate(person(ANA!), "proposal.accept", { proposalId: offer.id })).not.toHaveProperty("code");
    expect(await doc()).toMatchObject({ rev: 1, text: "Releases go out on Monday." });

    // Nor does it add to one, the text its owner accepted kept whole.
    expect(error(await save(BOT, BOT, 1, "Releases go out on Monday.\nAnd Friday."))).toEqual([409, "refused", "proposed"]);
    expect(await doc()).toMatchObject({ rev: 1, text: "Releases go out on Monday." });
    expect((await offers()).map((o: any) => o.state)).toEqual(["accepted", "open"]);
  });

  // As designed, not a hole: a bot has one memory, and its own session hears every conversation (design 031 1, 028 guarantee 4).
  it("let its own session read and write every conversation, and any conversation tell or interrupt it; no conversation reaches another", async () => {
    const { BOT, byKey, say } = await world();
    const [ben, cat] = [(await say(BEN!)).body.sessionId, (await say(CAT!)).body.sessionId] as [string, string];
    const turn = (as: string, to: string) => byKey(as, "POST", `/sessions/${to}/turns`, { input: "Noted" });

    for (const talk of [ben, cat]) {
      expect((await byKey(BOT, "GET", `/sessions/${talk}`)).status).toBe(200);
      expect((await byKey(BOT, "GET", `/sessions/${talk}/events`)).status).toBe(200);
      expect((await turn(BOT, talk)).status).toBe(202);
      expect((await turn(talk, BOT)).status).toBe(202);
      expect((await byKey(talk, "POST", `/sessions/${BOT}/interrupt`, {})).status).toBeLessThan(300);
    }
    expect((await byKey(ben, "GET", `/sessions/${cat}`)).status).toBe(404);
    expect((await byKey(ben, "GET", `/sessions/${cat}/events`)).status).toBe(404);
    expect((await turn(ben, cat)).status).toBe(404);
    expect((await byKey(ben, "POST", `/sessions/${cat}/interrupt`, {})).status).toBe(404);
  });

  // The runner reads a page and the overview for its agent, whom anyone in the conversation can ask what they say.
  it("shows a conversation's own key no other conversation's needs, on any page or in the overview, and the bot's key all; /bots/{bot} is neither's", async () => {
    const { BOT, byKey, call, say, store, need } = await world();
    const [ben, cat] = [(await say(BEN!)).body.sessionId, (await say(CAT!)).body.sessionId] as [string, string];
    const [bens, cats, bots] = [await need(ben), await need(cat), await need(BOT)];
    // What the bot asks its owner is in neither's answer, the bot's own included.
    const proposal = { kind: "connection", id: "con_1", name: "Linear", label: "Linear (ana@acme.test)", rights: "use", audience: "org", asked: { sessionId: ben, reason: "to see the ticket", at: new Date().toISOString() } } as BotProposal;
    const owners = await store((sql) => transact(sql, Date.now(), (tx) => addNeed(tx, { sessionId: BOT, what: "Add Linear?", options: [{ label: "Yes" }], recommend: null, holds: null, proposal })));
    expect((await call(ANA!, "GET", `/bots/${BOT}/needs`)).body.needs.map((n: any) => n.id)).toContain(owners);
    const ids = (needs: { id: string }[]) => new Set(needs.map((n) => n.id));
    const onPage = async (as: string, of: string) => {
      const { status, body } = await byKey(as, "GET", `/work/threads/${of}/page`);
      return status === 200 ? ids(body.page.sections.find((s: any) => s.name === "needs").rows) : status;
    };
    const inOverview = async (as: string) => ids((await byKey(as, "GET", "/work/overview")).body.threads.flatMap((t: any) => t.needs));

    expect(await onPage(ben, ben)).toEqual(new Set([bens]));
    const page = (await onPage(ben, BOT)) as Set<string>;
    expect(page).toContain(bens);
    const hidden = [cats, owners];
    expect(hidden.filter((n) => page.has(n))).toEqual([]);
    expect(await onPage(ben, cat)).toBe(404);
    const overview = await inOverview(ben);
    expect(overview).toContain(bens);
    expect(hidden.filter((n) => overview.has(n))).toEqual([]);

    expect(await onPage(BOT, BOT)).toEqual(new Set([bens, cats, bots]));
    expect(await inOverview(BOT)).toEqual(new Set([bens, cats, bots]));

    for (const as of [ben, BOT]) {
      for (const read of ["needs", "events"]) expect(error(await byKey(as, "GET", `/bots/${BOT}/${read}`))).toEqual([403, "forbidden", "published_bot"]);
    }
  });
});
