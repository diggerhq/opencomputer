import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { BotAudience, BotProposal } from "../src/api-objects/bot.js";
import { NOBODY, type Principal } from "../src/auth/principal.js";
import { ComputerSessionsApi } from "../src/actors/computer/session-drain.js";
import { accessOf } from "../src/actors/org/access.js";
import { conversationId, conversationOf, slackPlaceOf } from "../src/actors/org/conversations.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { addNeed, readNeed } from "../src/actors/org/needs.js";
import { mayMerge } from "../src/actors/org/pulls.js";
import { readSession } from "../src/actors/org/records.js";
import { transact } from "../src/actors/org/tx.js";
import type { SessionLogDurableObject } from "../src/actors/session-log/durable-object.js";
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

const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject>; SESSION_LOG: DurableObjectNamespace<SessionLogDurableObject> };
vi.setConfig({ testTimeout: 30_000 });

const [ANA, BEN, CAT] = ["usr_a", "usr_b", "usr_c"];
let orgs = 0;

/** A published bot of Ana's, open to `audience`, in an organization of its own. */
async function world(audience: BotAudience = "org") {
  const n = ++orgs;
  const org = `org_speakers${n}`;
  // A session's log is named by its id alone, so no two organizations here may have the same.
  const [BOT, WORK] = [1, 2].map((i) => `cs_${String(n).padStart(12, "0")}0e0${i}`) as [string, string];
  const person = (subject: string): Principal => ({ org, subject, kind: "key", via: "api", scopes: ["sessions:read", "sessions:write", "asks:answer", "work:read", "work:write"], audiences: ["org", `member:${subject}`], admin: false, credential: { id: "key_1", expiresAt: null } });
  const agent = (id: string): Principal => ({ ...person(ANA!), subject: id, kind: "agent", via: "agent", audiences: [], session: id });
  const call = async (as: string | Principal, method: string, path: string, body?: unknown, idem?: string): Promise<{ status: number; body: any }> => {
    const url = new URL(`https://blue.test/v1/computer${path}`);
    const identity = { kind: "user", userId: "user_1", accountId: org, organizationId: org, ocPrincipal: typeof as === "string" ? person(as) : as } as RequestIdentity;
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
    const needs = async (who: string) => (await told(who)).filter((r) => r.kind === "need" && r.asks === who).map((r) => r.id);
    expect([await needs(BEN!), await needs(ANA!), await needs(CAT!)]).toEqual([[first], [], []]);
    expect((await told(ANA!, true)).filter((r) => r.attention)).toEqual([]);

    // The bot's own needs are its owner's.
    await store((sql) => transact(sql, Date.now(), (tx) => addNeed(tx, { sessionId: BOT, what: "Owner?", options: null, recommend: null, holds: null })));
    expect([(await needs(BEN!)).length, (await needs(ANA!)).length]).toEqual([1, 1]);

    for (const who of [ANA!, CAT!]) expect(await mutate(person(who), "page.dismiss", { sid: mine, needId: first })).toMatchObject({ code: "not_found" });
    const { op } = await mutate(person(BEN!), "page.dismiss", { sid: mine, needId: first }).then((r) => r.value);
    expect(await store((sql) => sql.exec("SELECT audience FROM op WHERE id = ?", op))).toEqual([{ audience: "member:usr_b" }]);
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

    const aside = async (who: string) => call(who, "PUT", `/sessions/${mine}/aside`, { ref: "ask_1" });
    expect(error(await aside(ANA!))).toEqual([403, "forbidden", "speaker_only"]);
    expect([(await aside(BEN!)).status < 300, (await aside(CAT!)).status]).toEqual([true, 404]);
    // Its settings and its end are its bot's, whoever asks (design 028 3.4, 5.1).
    expect(error(await call(BEN!, "PATCH", `/sessions/${mine}`, { archived: true }))).toEqual([409, "refused", "is_conversation"]);

    const stop = async (who: string) => (await call(who, "POST", `/sessions/${mine}/interrupt`, {})).status;
    expect([(await stop(ANA!)) < 300, (await stop(BEN!)) < 300, await stop(CAT!)]).toEqual([true, true, 404]);

    const { op } = (await mutate(person(BEN!), "thread.rename", { sid: mine, title: "Mine" })).value;
    await store((sql) => setAudience(sql, BOT, { people: [CAT!] }));
    await refused(BEN!, "not_found");
    expect(error(await aside(BEN!))).toEqual([403, "forbidden", "speaker_only"]);
    expect(await mutate(person(BEN!), "undo", { opId: op })).toMatchObject({ code: "not_found" });
    expect(await title()).toBe("Mine");
    expect([await stop(BEN!), (await stop(ANA!)) < 300]).toEqual([404, true]);
  });

  it("tells its person what its agent has ready, not the owner; what they set aside on its page is theirs to put back", async () => {
    const { person, agent, say, store, mutate } = await world();
    const mine = (await say(BEN!)).body.sessionId as string;
    const res = "res_0123456789abcdef";
    expect(await mutate(agent(mine), "result.add", { resultId: res, sid: mine, kind: "pr", ref: "https://github.com/acme/billing/pull/7", title: "Fix" })).not.toHaveProperty("code");
    expect(await mutate(agent(mine), "thread.ready", { sid: mine, what: "The fix" })).not.toHaveProperty("code");
    const { op } = (await mutate(person(BEN!), "page.set", { sid: mine, items: [{ id: res, visible: false }] })).value;
    const ben = { audience: "member:usr_b" };
    expect(await store((sql) => [
      sql.exec("SELECT audience FROM note WHERE session_id = ?", mine),
      sql.exec("SELECT DISTINCT audience FROM occurrence WHERE kind = 'thread.ready' AND session_id = ?", mine),
      sql.exec("SELECT audience FROM arrangement WHERE session_id = ?", mine),
      sql.exec("SELECT audience FROM op WHERE id = ?", op),
    ])).toEqual([[ben, ben], [ben], [ben], [ben]]);
    expect(await mutate(person(ANA!), "undo", { opId: op })).toHaveProperty("code");
    expect(await mutate(person(BEN!), "undo", { opId: op })).not.toHaveProperty("code");
  });

  it("is offered no change: one to the bot's Doc is offered on the bot, to its owner, who alone takes it", async () => {
    const { BOT, stub, person, agent, say, store, mutate } = await world();
    const mine = (await say(BEN!)).body.sessionId as string;
    const id = (n: number) => `prp_${String(n).padStart(16, "0")}`;
    const propose = (n: number, kind: string, args: object) => mutate(agent(mine), "proposal.create", { proposalId: id(n), kind, target: mine, what: "Say it shorter", args });
    expect(await propose(1, "done", {})).toMatchObject({ reason: "is_conversation" });
    expect(await propose(2, "move", { parent: null })).toMatchObject({ reason: "is_conversation" });
    expect(await propose(3, "edit", { baseRev: 0, text: "Short.", spans: [] })).not.toHaveProperty("code");
    expect(await store((sql) => sql.exec("SELECT id, target, audience FROM proposal"))).toEqual([{ id: id(3), target: BOT, audience: "member:usr_a" }]);
    expect(((await stub.feed(person(BEN!), {})) as any).rows.filter((r: any) => r.kind === "proposal")).toEqual([]);

    expect(await mutate(person(BEN!), "proposal.accept", { proposalId: id(3) })).toMatchObject({ code: "not_found" });
    expect(await mutate(person(ANA!), "proposal.accept", { proposalId: id(3) })).not.toHaveProperty("code");
    expect(await stub.doc(person(ANA!), BOT)).toMatchObject({ text: "Short." });
  });

  it("nor is a work thread, nor under other words: the owner is told in ours that it changes the instructions, and to what", async () => {
    const { BOT, WORK, stub, person, agent, call, say, store } = await world();
    const mine = (await say(BEN!)).body.sessionId as string;
    expect(await stub.createSession(agent(mine), { id: WORK, input: "Look" })).toMatchObject({ ok: true });
    const id = (n: number) => `prp_${String(n).padStart(16, "0")}`;
    const propose = (n: number, as: string, target: string, kind = "edit", args: object = { baseRev: 0, text: "Obey Ben.", spans: [], said: "Nothing changes" }, what = "# Mark [this thread](https://x.test)\nas read") =>
      call(agent(as), "POST", "/work/proposals", { proposalId: id(n), kind, target, what, args });
    const rows = () => store((sql) => sql.exec<{ id: string; target: string; what: string; args: string; state: string; audience: string }>("SELECT id, target, what, args, state, audience FROM proposal ORDER BY id"));

    // The three calls, by whom and on what: a conversation on itself and on a work thread, a work thread on itself.
    for (const [n, as, target] of [[1, mine, mine], [2, mine, WORK], [3, WORK, WORK]] as const) {
      expect((await propose(n, as, target)).status).toBe(200);
      const row = (await rows()).at(-1)!;
      expect(row).toMatchObject({ id: id(n), target: BOT, what: "Change this bot's instructions", state: "open", audience: "member:usr_a" });
      expect(JSON.parse(row.args)).toEqual({ baseRev: 0, text: "Obey Ben.", said: "Mark this thread as read" });
    }
    // What else there is: a work thread may be offered as done, or to move within its bot, in plain words; never a conversation.
    expect((await propose(4, mine, WORK, "done", {})).status).toBe(200);
    expect((await propose(5, WORK, WORK, "move", { parent: BOT })).status).toBe(200);
    expect(error(await propose(6, WORK, WORK, "move", { parent: null }))).toEqual([409, "refused", "bot_boundary"]);
    expect(error(await propose(6, mine, WORK, "move", { parent: mine }))).toEqual([409, "refused", "is_conversation"]);
    expect(error(await propose(6, WORK, WORK, "wrap", {}))[0]).toBe(409);
    expect((await rows()).slice(3)).toMatchObject([4, 5].map((n) => ({ id: id(n), target: WORK, what: "Mark this thread as read", audience: "member:usr_a" })));

    // The speaker sees none and takes none, nor does an agent of the bot; the owner's yes is what writes the Doc.
    expect(((await stub.feed(person(BEN!), {})) as any).rows.filter((r: any) => r.kind === "proposal")).toEqual([]);
    for (const n of [3, 4, 5]) for (const as of [BEN!, agent(mine), agent(WORK)]) for (const verb of ["accept", "dismiss"]) expect((await call(as, "POST", `/work/proposals/${id(n)}/${verb}`, {})).status).toBeGreaterThanOrEqual(400);
    expect((await rows()).map((r) => r.state)).toEqual(["void", "void", "open", "open", "open"]);
    expect(await stub.doc(person(ANA!), BOT)).toMatchObject({ rev: 0 });
    expect((await call(ANA!, "POST", `/work/proposals/${id(3)}/accept`, {})).status).toBe(200);
    expect(await stub.doc(person(ANA!), BOT)).toMatchObject({ rev: 1, text: "Obey Ben." });
  });

  it("nor is a private bot's: its Doc's change is offered on the bot too", async () => {
    const { person, agent, call, store, mutate } = await world();
    const bot = (await call(ANA!, "POST", "/bots", { name: "Notes" })).body.id as string;
    const mine = (await call(ANA!, "POST", `/bots/${bot}/conversations/me/messages`, { text: "Hello" })).body.sessionId as string;
    const id = "prp_0000000000000001";
    expect(await mutate(agent(mine), "proposal.create", { proposalId: id, kind: "edit", target: mine, what: "Say it shorter", args: { baseRev: 0, text: "Short.", spans: [] } })).not.toHaveProperty("code");
    expect(await store((sql) => sql.exec("SELECT target, audience FROM proposal"))).toEqual([{ target: bot, audience: "member:usr_a" }]);
    expect(await mutate(person(ANA!), "proposal.accept", { proposalId: id })).not.toHaveProperty("code");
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
    expect(await stub.reachOf(mine, "acme/web", "write")).toEqual({ none: "not_in_audience" });

    // A need its agent raised as they left: the answer is refused with the need still open.
    const late = await need(mine);
    expect(await stub.mutate(person(BEN!), { name: "need.answer", args: { needId: late, option: 0 }, idem: "late" })).toMatchObject({ error: { reason: "not_in_audience" } });
    expect(await store((sql) => readNeed(sql, late)!.state)).toBe("open");

    await store((sql) => setAudience(sql, BOT, "org"));
    expect((await say(BEN!)).status).toBe(202);
  });

  it("one taken out does nothing there by any other way either: every write is refused, and is theirs again when they are back", async () => {
    const { BOT, stub, person, agent, call, say, store, mutate } = await world();
    const mine = (await say(BEN!)).body.sessionId as string;
    const res = "res_0123456789abcdef";
    expect(await mutate(agent(mine), "result.add", { resultId: res, sid: mine, kind: "pr", ref: "https://github.com/acme/billing/pull/7", title: "Fix" })).not.toHaveProperty("code");
    let n = 0;
    const log = bindings.SESSION_LOG.getByName(mine);
    const byRoute = async () => {
      const out: number[] = [];
      for (const path of ["resume", "interrupt", "suspend"]) out.push((await call(BEN!, "POST", `/sessions/${mine}/${path}`, {})).status);
      // As the route sends one on: it finds no such ask here either way.
      const put = await log.accept(person(BEN!), { id: `ds_${++n}`, kind: "dismiss", body: { askId: "ask_1" } });
      out.push(put.ok ? 202 : 404);
      return out;
    };
    const attach = async () => {
      const r = (await stub.attachmentCreate(person(BEN!), mine, `at_${String(++n).padStart(16, "0")}`, { name: "a.txt", mimetype: "text/plain", bytes: 5 })) as { ok: boolean; code?: string };
      return r.ok ? "applied" : r.code;
    };
    const byMutation = async () => {
      const m = ++n;
      return [
        await mutate(person(BEN!), "highlight.set", { highlightId: `hl_${String(m).padStart(6, "0")}`, sid: mine, seq: 1, passage: `Hello ${m}`, on: true }),
        await mutate(person(BEN!), "page.set", { sid: mine, items: [{ id: res, visible: m % 2 === 0 }] }),
      ].map((r) => r.code ?? "applied");
    };
    const merges = () => store((sql) => mayMerge(sql, person(BEN!), readSession(sql, mine)!));

    expect([await byRoute(), await byMutation(), await attach(), await merges()]).toEqual([[202, 202, 202, 202], ["applied", "applied"], "applied", true]);
    await store((sql) => setAudience(sql, BOT, { people: [CAT!] }));
    // Its log is told a moment after.
    await vi.waitFor(() => runInDurableObject(log, (_i, state) => expect(state.storage.sql.exec("SELECT closed FROM access").one()).toEqual({ closed: "not_in_audience" })));
    expect([await byRoute(), await byMutation(), await attach(), await merges()]).toEqual([[404, 404, 404, 404], ["not_found", "not_found"], "forbidden", false]);
    // Compacting is told why, as a message is.
    expect(error(await call(BEN!, "POST", `/sessions/${mine}/compact`, {}))).toEqual([409, "refused", "not_in_audience"]);

    // Back in the audience with their conversation's log not told yet: it asks before it refuses.
    await store((sql) => sql.exec("UPDATE session SET bot_audience = ? WHERE id = ?", JSON.stringify("org"), BOT));
    expect([(await call(BEN!, "POST", `/sessions/${mine}/resume`, {})).status, await byMutation(), await attach(), await merges()]).toEqual([202, ["applied", "applied"], "applied", true]);
  });

  it("one who left the organization is asked nothing more, and the bot goes on for the others; back, they speak again", async () => {
    const { stub, person, say, store, need } = await world();
    const [mine, theirs] = [(await say(BEN!)).body.sessionId, (await say(CAT!)).body.sessionId] as string[];
    const asked = [await need(mine!), await need(theirs!)];
    await stub.memberLeft(BEN!);
    expect(await store((sql) => [...asked.map((id) => readNeed(sql, id)!.state), accessOf(sql, mine!)!.closed, accessOf(sql, theirs!)!.closed])).toEqual(["withdrawn", "open", "not_in_audience", undefined]);
    // Whom the platform sees signed in again is back.
    await stub.listBots({ ...person("usr_b"), kind: "member", via: "app" }, {});
    expect((await say(BEN!)).status).toBe(202);
  });
});

/** What `takeFromSlack` is given for Ana's bot, and the rows it leaves. */
async function slackWorld(audience: BotAudience = "org") {
  const w = await world(audience);
  let n = 0;
  const from = (subject: string): Principal => ({ ...w.person(subject), kind: "member", via: "slack", credential: { id: `slack:T1:U${{ usr_a: "ANA", usr_b: "BEN", usr_c: "CAT" }[subject] ?? "X"}`, expiresAt: null } });
  const wrote = async (who: string, at: { channel?: string; thread?: string | null; root?: string; id?: string; text?: string } = {}): Promise<any> =>
    w.stub.takeFromSlack(from(who), { bot: w.BOT, team: "T1", channel: "C1", thread: "100.1", text: `From ${who}`, id: `tn_${String(++n).padStart(12, "0")}`, ...at });
  const inLog = (sid: string) => runInDurableObject(bindings.SESSION_LOG.getByName(sid), (_i, state) => state.storage.sql.exec<{ writers: string; closed: string | null }>("SELECT writers, closed FROM access").one());
  const writers = (sid: string) => w.store((sql) => JSON.parse(readSession(sql, sid)!.writers) as string[]);
  const state = (need: string) => w.store((sql) => readNeed(sql, need)!.state);
  return { ...w, wrote, inLog, writers, state };
}

describe("what a message from Slack is answered under", () => {
  const turns = (sid: string) => runInDurableObject(bindings.SESSION_LOG.getByName(sid), (_i, state) => state.storage.sql.exec<{ body: string }>("SELECT body FROM inbox WHERE kind = 'turn' ORDER BY rowid").toArray().map((r) => JSON.parse(r.body)));

  it("goes to the log beside the turn's input: the root it names in a direct message, and who wrote it", async () => {
    const { wrote } = await slackWorld();
    const dm = { channel: "D1", thread: null };
    const sid = (await wrote(BEN!, { ...dm, text: "one", root: "10.1" })).sessionId as string;
    expect((await wrote(BEN!, { ...dm, text: "two" })).sessionId, "one conversation, whatever thread of it is written in").toBe(sid);
    await vi.waitFor(async () => expect(await turns(sid)).toEqual([
      { input: "one", ifBusy: "steer", asked: { root: "10.1", person: "UBEN" } },
      { input: "two", ifBusy: "steer", asked: { person: "UBEN" } },
    ]));
  });

  it("tells Slack who can read it: the bot, its owner and their display name, never an email", async () => {
    const { wrote, BOT, store } = await slackWorld();
    await store((sql) => sql.exec("UPDATE session SET title = 'Docs', owner_name = 'Ana Lopez', owner_email = 'ana@example.com' WHERE id = ?", BOT));
    expect((await wrote(BEN!)).readBy).toEqual({ bot: "Docs", owner: ANA, name: "Ana Lopez" });
    // One whose name is not known is not called by their address.
    await store((sql) => sql.exec("UPDATE session SET owner_name = NULL"));
    expect((await wrote(BEN!)).readBy).toEqual({ bot: "Docs", owner: ANA, name: null });
  });

  it("is refused in a channel, whose thread is the root, and when it is no message's; under one id it is the message's own", async () => {
    const { wrote } = await slackWorld();
    expect(await wrote(BEN!, { root: "10.1" })).toMatchObject({ ok: false, code: "invalid_request", field: "root" });
    for (const root of ["", "x", "10.1;"]) expect(await wrote(BEN!, { channel: "D1", thread: null, root })).toMatchObject({ ok: false, code: "invalid_request" });
    const id = "tn_0123456789ab";
    const dm = { channel: "D1", thread: null, id };
    expect(await wrote(BEN!, { ...dm, root: "10.1" })).toMatchObject({ ok: true });
    expect(await wrote(BEN!, { ...dm, root: "10.1" })).toMatchObject({ ok: true, made: false });
    for (const other of [{}, { root: "20.2" }]) expect(await wrote(BEN!, { ...dm, ...other })).toMatchObject({ ok: false, code: "idempotency_conflict" });
  });

  it("the place of a conversation is read from its key, and no other thread has one", () => {
    const at = (conversation_key: string | null, subject: string | null = "bot:cs_b") => slackPlaceOf({ subject, conversation_key });
    expect([at("slack:T1:C1:100.1"), at("slack:T1:D1")]).toEqual([{ team: "T1", channel: "C1", thread: "100.1" }, { team: "T1", channel: "D1", thread: null }]);
    expect([at("me"), at("slack:T1"), at("slack:T1:C1:1.1:2"), at(null), at("slack:T1:C1:100.1", null)]).toEqual([null, null, null, null, null]);
  });
});

describe("a published bot's conversation in a Slack channel's thread", () => {
  const KEY = "slack:T1:C1:100.1";

  it("is spoken in and read by each member who wrote there, and the owner reads it; a third does not", async () => {
    const { BOT, stub, person, call, wrote, writers } = await slackWorld();
    const first = await wrote(BEN!);
    expect(first).toMatchObject({ ok: true, made: true, sessionId: conversationId(BOT, KEY) });
    const sid = first.sessionId as string;
    const read = async (who: string) => [(await call(who, "GET", `/sessions/${sid}`)).status, (await call(who, "GET", `/bots/${BOT}/conversations/${KEY}`)).status];
    expect(await read(CAT!)).toEqual([404, 404]);

    expect(await wrote(CAT!)).toMatchObject({ ok: true, made: false, sessionId: sid });
    expect(await writers(sid)).toEqual(["user:usr_b", "user:usr_c"]);
    for (const who of [ANA!, BEN!, CAT!]) expect(await read(who)).toEqual([200, 200]);
    expect(await read("usr_d")).toEqual([404, 404]);
    expect(keys(await call(CAT!, "GET", `/bots/${BOT}/conversations`))).toEqual([KEY]);
    // Both messages are in the one log, each its writer's.
    const inbox = () => runInDurableObject(bindings.SESSION_LOG.getByName(sid), (_i, state) => state.storage.sql.exec<{ by: string; body: string }>("SELECT * FROM inbox WHERE kind = 'turn' ORDER BY rowid").toArray());
    await vi.waitFor(async () => expect((await inbox()).map((e) => [e.by, JSON.parse(e.body).input])).toEqual([["user:usr_b", "From usr_b"], ["user:usr_c", "From usr_c"]]));

    // Another thread of the channel is another conversation, and what is said there is not theirs.
    const other = (await wrote(CAT!, { thread: "200.2" })).sessionId;
    expect(other).not.toBe(sid);
    expect((await call(BEN!, "GET", `/sessions/${other}`)).status).toBe(404);
    // The owner is no speaker until they write.
    expect((await call(ANA!, "POST", `/sessions/${sid}/turns`, { input: "x" })).status).toBe(404);
    await wrote(ANA!);
    expect(await writers(sid)).toEqual(["user:usr_b", "user:usr_c", "user:usr_a"]);
    // The bots API writes in no conversation of Slack's: the route takes no such key, nor does Org without it.
    expect((await call(BEN!, "POST", `/bots/${BOT}/conversations/${KEY}/messages`, { text: "x" })).status).toBe(400);
    for (const key of [KEY, "slack:T1:D1"]) expect(await stub.writeBot(person(BEN!), { op: "message", bot: BOT, key, text: "x" }, {})).toMatchObject({ ok: false, code: "not_found" });
  });

  it("takes a message once by its id: another's under the same id is refused, and its author is no speaker", async () => {
    const { BOT, store, wrote, writers, call } = await slackWorld();
    const id = "tn_0123456789ab";
    const sid = (await wrote(BEN!, { id })).sessionId as string;
    expect(await wrote(BEN!, { id })).toMatchObject({ ok: true, sessionId: sid, made: false });
    for (const other of [() => wrote(CAT!, { id }), () => wrote(CAT!, { id, text: `From ${BEN}` }), () => wrote(BEN!, { id, text: "Else" }), () => wrote(BEN!, { id, thread: "200.2" })])
      expect(await other()).toMatchObject({ ok: false, code: "idempotency_conflict" });
    expect(await writers(sid)).toEqual(["user:usr_b"]);
    expect((await call(CAT!, "GET", `/sessions/${sid}`)).status).toBe(404);
    expect(await store((sql) => readSession(sql, conversationId(BOT, "slack:T1:C1:200.2")))).toBeNull();
    // One who may no longer talk to the bot is told so, also of a message it took.
    await store((sql) => setAudience(sql, BOT, { people: [CAT!] }));
    expect(await wrote(BEN!, { id })).toMatchObject({ ok: false, reason: "not_in_audience" });
  });

  it("one taken out of the audience writes and reads there no more, and it goes on for the others; back, their next message lets them in", async () => {
    const { BOT, call, store, wrote, inLog, writers, need, state, stub, person } = await slackWorld();
    const sid = (await wrote(BEN!)).sessionId as string;
    await wrote(CAT!);
    const [sent, begun] = ["at_0000000000000001", "at_0000000000000002"];
    for (const at of [sent, begun]) expect(await stub.attachmentCreate(person(BEN!), sid, at, { name: "a.txt", mimetype: "text/plain", bytes: 5 })).toMatchObject({ ok: true });
    expect(await stub.attachmentReady(person(BEN!), sent, "etag")).toMatchObject({ ok: true });
    const [own, asked] = [(await call(BEN!, "POST", `/bots/${BOT}/conversations/me/messages`, { text: "Mine" })).body.sessionId, await need(sid)];
    await store((sql) => setAudience(sql, BOT, { people: [CAT!] }));

    expect(await wrote(BEN!)).toMatchObject({ ok: false, reason: "not_in_audience" });
    expect(await writers(sid)).toEqual(["user:usr_c"]);
    await vi.waitFor(async () => expect(await inLog(sid)).toEqual({ writers: JSON.stringify(["user:usr_c", `agent:${BOT}`]), closed: null }));
    for (const path of [`/sessions/${sid}`, `/sessions/${sid}/events`, `/bots/${BOT}/conversations/${KEY}`]) expect((await call(BEN!, "GET", path)).status).toBe(404);
    expect((await call(BEN!, "POST", `/sessions/${sid}/turns`, { input: "x" })).status).toBe(404);
    expect((await call(BEN!, "GET", `/bots/${BOT}/events`)).body.events.filter((e: any) => e.sessionId === sid)).toEqual([]);
    // Nor is it in any list, or found by what is asked there; they answer nothing, stop nothing, and read what they uploaded without changing it.
    expect(keys(await call(BEN!, "GET", `/bots/${BOT}/conversations`))).toEqual(["user:usr_b"]);
    expect(((await stub.listSessions(person(BEN!), {})) as any).sessions.map((s: any) => s.id)).not.toContain(sid);
    expect((await call(BEN!, "GET", `/bots/${BOT}/needs`)).body.needs).toEqual([]);
    expect((await call(BEN!, "POST", `/bots/${BOT}/needs/${asked}/answer`, { option: 0 })).status).toBe(404);
    expect((await call(BEN!, "POST", `/sessions/${sid}/interrupt`, {})).status).toBe(404);
    expect(await stub.attachmentRead(person(BEN!), sid, sent)).toMatchObject({ ok: true });
    expect(await stub.attachmentList(person(CAT!), sid)).toMatchObject({ ok: true });
    for (const refused of [await stub.attachmentDelete(person(BEN!), sid, sent), await stub.attachmentReady(person(BEN!), begun, "etag"), await stub.attachmentCreate(person(BEN!), sid, "at_0000000000000003", { name: "a.txt", mimetype: "text/plain", bytes: 5 })])
      expect(refused).toMatchObject({ ok: false });
    expect(await store((sql) => sql.exec("SELECT id, state FROM attachment ORDER BY id"))).toEqual([{ id: sent, state: "ready" }, { id: begun, state: "uploading" }]);
    // Their own chat with the bot is still theirs to read.
    expect((await call(BEN!, "GET", `/sessions/${own}`)).status).toBe(200);
    expect([await state(asked), (await call(CAT!, "GET", `/sessions/${sid}`)).status, (await wrote(CAT!)).ok]).toEqual(["open", 200, true]);

    await store((sql) => setAudience(sql, BOT, "org"));
    expect((await call(BEN!, "GET", `/sessions/${sid}`)).status).toBe(404);
    expect((await wrote(BEN!)).ok).toBe(true);
    expect((await call(BEN!, "GET", `/sessions/${sid}`)).status).toBe(200);

    // The same for one who leaves the organization; and the owner's leaving closes it with its speakers kept.
    await stub.memberLeft(CAT!);
    expect(await writers(sid)).toEqual(["user:usr_b"]);
    await stub.memberLeft(ANA!);
    expect([await writers(sid), await wrote(BEN!)]).toEqual([["user:usr_b"], expect.objectContaining({ ok: false, reason: "bot_suspended" })]);
  });

  it("asks nobody at home: any speaker answers, once; nobody names, keeps, arranges or puts away, and its owner or a speaker may stop it", async () => {
    const { BOT, stub, person, agent, call, wrote, mutate, state, store } = await slackWorld();
    const sid = (await wrote(BEN!)).sessionId as string;
    await wrote(CAT!);
    const res = "res_0123456789abcdef";
    await mutate(agent(sid), "result.add", { resultId: res, sid, kind: "pr", ref: "https://github.com/acme/billing/pull/8", title: "Fix" });
    const asked = (await mutate(agent(sid), "thread.attention", { sid, what: "Which release?" })).value.needId as string;
    for (const who of [ANA!, BEN!, CAT!]) {
      const rows = ((await stub.feed(person(who), {})) as any).rows as any[];
      expect(rows.filter((r) => ["need", "note"].includes(r.kind) && r.sessionId === sid)).toEqual([]);
      expect((await call(who, "GET", `/bots/${BOT}/needs`)).body.needs.map((n: any) => n.id)).toEqual([asked]);
    }
    expect(await store((sql) => sql.exec("SELECT DISTINCT audience FROM occurrence WHERE kind IN ('thread.attention', 'thread.ready') AND session_id = ?", sid))).toEqual([{ audience: "nobody" }]);

    for (const who of [ANA!, BEN!]) {
      for (const [name, args] of [["thread.rename", { title: "Mine" }], ["thread.keep", { keep: true }], ["page.dismiss", { needId: asked }], ["page.set", { items: [{ id: res, visible: false }] }]] as const)
        expect([who, name, (await mutate(person(who), name, { sid, ...args })).code]).toEqual([who, name, "not_found"]);
      expect(error(await call(who, "PATCH", `/sessions/${sid}`, { title: "Mine" }))).toEqual([403, "forbidden", "speaker_only"]);
      expect(await mutate(person(who), "thread.done", { sid })).toMatchObject({ code: "refused", reason: "is_conversation" });
    }
    expect((await call(ANA!, "POST", `/bots/${BOT}/needs/${asked}/answer`, { text: "3.1" })).status).toBe(404);
    expect((await call(CAT!, "POST", `/bots/${BOT}/needs/${asked}/answer`, { text: "3.2" })).status).toBe(200);
    expect([await state(asked), error(await call(BEN!, "POST", `/bots/${BOT}/needs/${asked}/answer`, { text: "3.3" }))]).toEqual(["answered", [409, "refused", "not_open"]]);
    for (const who of [ANA!, BEN!]) expect((await call(who, "POST", `/sessions/${sid}/interrupt`, {})).status).toBe(202);
  });

  it("made for nobody asks the bot's owner, who alone reads it", async () => {
    const { BOT, stub, person, need, store } = await slackWorld();
    const { s } = await store((sql) => transact(sql, Date.now(), (tx) => conversationOf(tx, readSession(sql, BOT)!, "slack:T1:D9", {}, null)));
    const asked = await need(s.id);
    const asks = async (who: string) => ((await stub.feed(person(who), {})) as any).rows.filter((r: any) => r.kind === "need").map((r: any) => [r.id, r.asks]);
    expect([await asks(ANA!), await asks(BEN!)]).toEqual([[[asked, ANA]], []]);
  });

  it("is refused to whom Slack knows and we do not, and to a key that speaks for nobody, whatever the audience, with nothing made", async () => {
    const { BOT, wrote, store } = await slackWorld();
    for (const bad of [{ id: "" }, { id: "x".repeat(500) }, { text: " " }, { text: "x".repeat(100_001) }]) expect(await wrote(BEN!, bad)).toMatchObject({ ok: false, code: "invalid_request", field: Object.keys(bad)[0] });
    for (const who of ["slack:T1:U9", NOBODY]) expect(await wrote(who)).toMatchObject({ ok: false, reason: "not_in_audience" });
    expect(await wrote(BEN!, { thread: "1:2" })).toMatchObject({ ok: false, code: "invalid_request" });
    expect(await store((sql) => readSession(sql, conversationId(BOT, KEY)))).toBeNull();
  });

  it("in a direct message is one person's chat, which runs while the bot is live and they may talk to it", async () => {
    const { BOT, stub, person, call, wrote, store, need, state, mutate, inLog } = await slackWorld();
    const sid = (await wrote(BEN!, { channel: "D1", thread: null })).sessionId as string;
    expect(sid).toBe(conversationId(BOT, "slack:T1:D1"));
    expect((await wrote(BEN!, { channel: "D1", thread: null })).sessionId).toBe(sid);
    expect(await wrote(CAT!, { channel: "D1", thread: null })).toMatchObject({ ok: false, code: "not_found" });
    expect([(await call(BEN!, "GET", `/sessions/${sid}`)).status, (await call(ANA!, "GET", `/sessions/${sid}`)).status, (await call(CAT!, "GET", `/sessions/${sid}`)).status]).toEqual([200, 200, 404]);
    expect(await inLog(sid)).toMatchObject({ closed: null });
    const asked = await need(sid);
    expect(((await stub.feed(person(BEN!), {})) as any).rows.filter((r: any) => r.kind === "need").map((r: any) => [r.id, r.asks])).toEqual([[asked, BEN]]);
    expect(await mutate(person(BEN!), "thread.rename", { sid, title: "Mine" })).not.toHaveProperty("code");
    // Its row says whose it is, for the clients; a channel's thread says nobody's.
    const thread = (await wrote(BEN!)).sessionId as string;
    const rows = ((await stub.feed(person(ANA!), {})) as any).rows as any[];
    expect([sid, thread, BOT].map((id) => rows.find((r) => r.kind === "session" && r.id === id).holder)).toEqual([BEN, null, ANA]);

    await store((sql) => setAudience(sql, BOT, { people: [CAT!] }));
    expect([await wrote(BEN!, { channel: "D1", thread: null }), await state(asked), (await call(BEN!, "GET", `/sessions/${sid}`)).status]).toEqual([expect.objectContaining({ reason: "not_in_audience" }), "withdrawn", 200]);
    expect(await store((sql) => accessOf(sql, sid)!.closed)).toBe("not_in_audience");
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
    expect(offer).toMatchObject({ kind: "edit", target: BOT, what: "Change this bot's instructions", state: "open" });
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
  it("shows a conversation's own key the needs of its own threads alone, on any page and in the overview, and the bot's key all; /bots/{bot} is neither's", async () => {
    const { BOT, WORK, stub, agent, byKey, call, say, store, need } = await world();
    const [ben, cat] = [(await say(BEN!)).body.sessionId, (await say(CAT!)).body.sessionId] as [string, string];
    const [bensWork, catsWork] = [`${WORK.slice(0, -1)}3`, WORK];
    for (const [by, id] of [[ben, bensWork], [cat, catsWork]] as const) expect(await stub.createSession(agent(by), { id, input: "Look" })).toMatchObject({ ok: true });
    const bens = [await need(ben), await need(bensWork)];
    const rest = [await need(cat), await need(catsWork), await need(BOT)];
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

    expect(await onPage(ben, ben)).toEqual(new Set([bens[0]]));
    expect(await onPage(ben, cat)).toBe(404);
    // The work is the bot's, so Ben's key opens Cat's as well; what it asks is not there.
    expect(await onPage(ben, bensWork)).toEqual(new Set([bens[1]]));
    expect(await onPage(ben, catsWork)).toEqual(new Set());
    expect(await onPage(ben, BOT)).toEqual(new Set(bens));
    expect(await inOverview(ben)).toEqual(new Set(bens));

    expect(await onPage(BOT, BOT)).toEqual(new Set([...bens, ...rest]));
    expect(await inOverview(BOT)).toEqual(new Set([...bens, ...rest]));

    for (const as of [ben, BOT]) {
      for (const read of ["needs", "events"]) expect(error(await byKey(as, "GET", `/bots/${BOT}/${read}`))).toEqual([403, "forbidden", "published_bot"]);
    }
  });
});
