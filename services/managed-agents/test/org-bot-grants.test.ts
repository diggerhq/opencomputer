import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { mayRead, mayWrite, NOBODY, type Principal } from "../src/auth/principal.js";
import { memberId } from "../src/ids/session-ids.js";
import { accessOf } from "../src/actors/org/access.js";
import { addNeed, hearing, needsFor } from "../src/actors/org/needs.js";
import { readSession } from "../src/actors/org/records.js";
import { summaryOf } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import type { ConnectorStore } from "../src/edge/connectors/store.js";
import { ANA, BEN, bindings, CAT, error, PEOPLE, world } from "./bot-world.js";
import { open, publish, setAudience } from "./published-bot.js";

/**
 * What a published bot can use, over the API (design 031 3.1, 7). Permissions: an entry gives everyone who can talk to
 * the bot answers drawn from the owner's account, so who may change the list, and to what, is what is checked. From the
 * request to the rows, through the real route, Org, Computer and Account; GitHub's list of repositories is given.
 */

vi.setConfig({ testTimeout: 30_000 });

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
    expect(await put("repository/77", { rights: "admin" })).toEqual([400, "invalid_request", "rights"]);
    expect(await put(`connection/${anas}`, { rights: "write" })).toEqual([400, "invalid_request", "rights"]);
    expect(await put("password/API_KEY")).toEqual([404, "not_found", undefined]);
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

  it("the list of cards is of the published bots a person may talk to now, each card as it is read alone", async () => {
    const { BOT, PRIVATE, at, call, connection, store, admins, stub, person, agent } = await world();
    await call(ANA, "PUT", `${at}/connection/${await connection(ANA, "Linear")}`, { rev: 0 });
    const listed = async (who: Parameters<typeof call>[0]) => (await call(who, "GET", "/bots/cards")).body.cards.map((c: any) => c.id);
    // Its owner and whom it is for; a private bot is in nobody's, nor one that is not open yet.
    const closed = BOT.replace("0f01", "0f03");
    await store((sql) => publish(sql, closed, person(ANA).org, null, "org"));
    expect([await listed(ANA), await listed(BEN), await listed(CAT)]).toEqual([[BOT], [BOT], []]);
    expect((await call(BEN, "GET", "/bots/cards")).body.cards[0]).toEqual((await call(BEN, "GET", `/bots/${BOT}/card`)).body);
    expect(await listed(person(NOBODY))).toEqual([]);
    // An agent, where the person it works for reads the bot: what it sees itself, by its own rule.
    expect(await listed(agent(PRIVATE))).toEqual([]);
    // For everyone: whoever is in the organization, page by page, and in no other's list.
    await store((sql) => (open(sql, closed), setAudience(sql, BOT, "org")));
    const first = (await call(CAT, "GET", "/bots/cards?limit=1")).body;
    const second = (await call(CAT, "GET", `/bots/cards?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`)).body;
    expect([...first.cards, ...second.cards].map((c: any) => c.id)).toEqual([closed, BOT]);
    // Read together, each has what it was given and not what the other was.
    await admins([ANA]);
    await call(ANA, "PUT", `/bots/${closed}/grants/connection/${await connection(ANA, "Sentry")}`, { rev: 0 });
    await call(ANA, "PUT", `/bots/${closed}/grants/repository/77`, { rev: 1 });
    expect((await call(CAT, "GET", "/bots/cards")).body.cards.map((c: any) => c.canUse.map((u: any) => u.label))).toEqual([["Sentry", "acme/billing"], ["Linear"]]);
    expect(second.nextCursor).toBeNull();
    expect(error(await call(CAT, "GET", "/bots?cursor=" + encodeURIComponent(first.nextCursor)))).toEqual([400, "invalid_cursor", undefined]);
    expect((await (await world()).call(CAT, "GET", "/bots/cards")).body).toEqual({ cards: [], nextCursor: null });
    // Taken out: also one who has talked to it. Nobody is told of one whose owner left, or that ended.
    await call(BEN, "POST", `/bots/${BOT}/conversations/me/messages`, { text: "Hi" });
    await call(ANA, "PATCH", `/bots/${BOT}`, { audience: { people: [CAT] } });
    expect([await listed(BEN), await listed(CAT)]).toEqual([[closed], [closed, BOT]]);
    await stub.mutate({ ...person(ANA), kind: "member", via: "app" }, { name: "thread.done", args: { sid: closed }, idem: "ended" });
    expect(await listed(CAT)).toEqual([BOT]);
    await stub.memberLeft(ANA);
    expect(await listed(CAT)).toEqual([]);
  });

  it("a page of cards says of each bot what GitHub lets that one reach, and asks GitHub only for a list that lacks one", async () => {
    const { BOT, person, store } = await world();
    const org = person(ANA).org;
    const [SHARES, OWN] = [BOT.replace("0f01", "0f04"), BOT.replace("0f01", "0f05")];
    await store((sql) => [SHARES, OWN].forEach((bot) => publish(sql, bot, org, null, "org")));
    await (runInDurableObject as any)(bindings.COMPUTERS.getByName(org), async (instance: any, state: DurableObjectState) => {
      const reach = instance.reach;
      const lists: Record<string, { id: number; fullName: string }[]> = { org: [{ id: 77, fullName: "acme/billing" }], [OWN]: [{ id: 77, fullName: "acme/billing" }, { id: 78, fullName: "acme/web" }] };
      const keep = (of: string) => state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", of === "org" ? "repositories" : `repositories:${of}`, JSON.stringify(lists[of]));
      Object.keys(lists).forEach(keep);
      for (const bot of [BOT, SHARES, OWN]) state.storage.sql.exec("INSERT INTO bot_repositories (bot, repo_id, full_name, rights, at) VALUES (?, 77, 'acme/billing', 'read', 1)", bot);
      state.storage.sql.exec("INSERT INTO bot_repositories (bot, repo_id, full_name, rights, at) VALUES (?, 78, 'acme/web', 'read', 2)", OWN);
      const asked: string[] = [];
      // As it is outside this test world: what GitHub answers is kept, for the subject it was asked for.
      delete reach.relist;
      reach.refresh = async (bot: string) => (asked.push(bot === OWN ? OWN : "org"), keep(bot === OWN ? OWN : "org"), []);
      const cards = async () => Object.fromEntries(Object.entries((await instance.grantsOfBots([BOT, SHARES, OWN])) as Record<string, any[]>).map(([bot, list]) => [bot, list.map((g) => [g.id, g.available])]));
      expect(await cards()).toEqual({ [BOT]: [["77", true]], [SHARES]: [["77", true]], [OWN]: [["77", true], ["78", true]] });
      expect(asked).toEqual([]);
      // Gone from the organization's list, and in the bot's own yet: two bots share one listing, and the third needs none.
      state.storage.sql.exec("UPDATE settings SET value = '[]' WHERE key = 'repositories'");
      expect((await cards())[SHARES]).toEqual([["77", true]]);
      expect(asked).toEqual(["org"]);
      // Its own list lacks one the organization's has: it is not the bot's to use.
      lists[OWN] = [{ id: 78, fullName: "acme/web" }];
      keep(OWN);
      expect(await cards()).toEqual({ [BOT]: [["77", true]], [SHARES]: [["77", true]], [OWN]: [["77", false], ["78", true]] });
      expect(asked).toEqual(["org", OWN]);
      // Still missing, a moment later: GitHub was asked just now.
      await cards();
      expect(asked).toEqual(["org", OWN]);
    });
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
    /** A session's own need, as its agent raises it: the need, its event and the state. */
    const raise = (sid: string, what: string) => w.store((sql) => transact(sql, Date.now(), (tx) => void addNeed(tx, { sessionId: sid, what, options: null, recommend: null, holds: null })));
    const id = (end: string) => `${w.BOT.slice(0, -4)}00${end}`;
    const read = async (who: string | Principal, path: string) => (await w.call(who, "GET", path)).body;
    const needs = async (who: string | Principal) => (await read(who, `/bots/${w.BOT}/needs`)).needs.map((n: any) => n.what);
    const feed = async (who: string | Principal) => (await read(who, `/bots/${w.BOT}/events?limit=500`)).events as any[];
    return { ...w, ben, cat, ask, raise, id, repository, read, needs, feed };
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

  });

  it("what a need says goes to the same agents by every read; the threads and their titles stay shared", async () => {
    const w = await asked();
    expect((await w.repository()).status).toBe(200);
    // Each conversation starts work, which is placed beneath the bot, and it needs something; so does the bot itself, of its owner.
    const work = { ben: w.id("a1"), cat: w.id("a2"), own: w.id("a3") };
    for (const who of ["ben", "cat"] as const) expect(await w.stub.createSession(w.agent(w[who]), { id: work[who], title: `Work of ${who}` })).toMatchObject({ ok: true });
    // Work the bot started by itself is no conversation's: its agent hears neither them nor what the bot itself needs.
    expect(await w.stub.createSession(w.agent(w.BOT), { id: work.own, title: "Work of its own" })).toMatchObject({ ok: true });
    const saying = { [work.ben]: "Ben's work asks", [work.cat]: "Cat's work asks", [w.BOT]: "The bot asks", [w.cat]: "Which quarter?" };
    for (const sid of [work.ben, work.cat, w.BOT]) await w.raise(sid, saying[sid]!);

    const reads = (sid: string) => [`/bots/${w.BOT}/needs`, `/bots/${w.BOT}/events?limit=500`, `/work/threads/${w.BOT}/page`, "/work/overview", `/work/threads/${sid}/start`];
    const all = Object.values(saying);
    const hears = { [w.ben]: ["Ben's work asks"], [work.ben]: ["Ben's work asks"], [w.cat]: ["Cat's work asks", "Which quarter?"], [work.cat]: ["Cat's work asks", "Which quarter?"], [work.own]: [], [w.BOT]: all };
    for (const [sid, mine] of Object.entries(hears)) {
      const said = new Set<string>();
      for (const path of reads(sid)) {
        const { status, body } = await w.call(w.agent(sid), "GET", path);
        // A work thread is no party to the bot, and reads the bots API of it as anyone else does.
        if (status !== 200) expect([status, path.startsWith("/bots/")], `${sid} ${path}`).toEqual([404, true]);
        const text = JSON.stringify(body);
        for (const what of all) if (text.includes(what)) said.add(what);
        for (const what of all.filter((what) => !mine.includes(what))) expect(text, `${sid} ${path}`).not.toContain(what);
        expect(text, `${sid} ${path}`).not.toContain("acme/billing");
        expect(text, `${sid} ${path}`).not.toContain(` as ${ANA}`);
      }
      if (sid === w.BOT) expect([...said].sort()).toEqual([...mine].sort());
    }
    // It is not that they read nothing there.
    for (const path of ["/work/overview", `/work/threads/${w.ben}/start`]) {
      const text = JSON.stringify(await w.read(w.agent(w.ben), path));
      for (const shared of ["Ben's work asks", "Work of ben", "Work of cat"]) expect(text, path).toContain(shared);
    }
    expect(await w.needs(w.agent(w.ben))).toEqual(["Ben's work asks"]);
    expect((await w.needs(w.agent(w.cat))).sort()).toEqual(["Cat's work asks", "Which quarter?"]);
    expect((await w.needs(w.agent(w.BOT))).sort()).toEqual([...all].sort());
    expect(await w.needs(ANA)).toHaveLength(all.length + 1);
  });

  it("nor does the bot's state say that its owner was asked, or hide what else it waits on", async () => {
    const w = await asked();
    const told = async (sid: string) => {
      const as = w.agent(sid);
      const line = (await w.read(as, "/work/overview")).threads.find((t: any) => t.id === w.BOT).state;
      const start = (await w.read(as, `/work/threads/${sid}/start`)).start.threads.find((t: any) => t.id === w.BOT).state;
      const one = (await w.read(as, `/work/threads/${w.BOT}`)).rows.find((r: any) => r.id === w.BOT).blocked;
      const listed = (await w.read(as, "/work/threads")).rows.find((r: any) => r.id === w.BOT).blocked;
      const found = (await w.read(as, "/work/search?q=Bot")).rows.find((r: any) => r.id === w.BOT).blocked;
      const session = (await w.read(as, `/sessions/${w.BOT}`)).session.blocked;
      return [line, start, one, listed, found, session];
    };
    const waits = (yes: boolean) => [...Array(2).fill(yes ? "needs_you" : "idle"), ...Array(4).fill(yes)];
    await w.store((sql) => void sql.exec("UPDATE session SET title = 'Bot' WHERE id = ?", w.BOT));
    for (const sid of [w.ben, w.BOT]) expect(await told(sid)).toEqual(waits(false));
    expect((await w.repository()).status).toBe(200);
    for (const sid of [w.ben, w.BOT]) expect(await told(sid)).toEqual(waits(false));
    expect((await w.read(ANA, `/sessions/${w.BOT}`)).session.blocked).toBe(true);
    // A turn of its own failed: that is said, the ask open or not.
    await w.store((sql) => {
      const summary = { ...summaryOf(readSession(sql, w.BOT)!), lastTurn: { id: "tn_1", status: "failed" } };
      sql.exec("UPDATE session SET summary = ? WHERE id = ?", JSON.stringify(summary), w.BOT);
    });
    for (const sid of [w.ben, w.BOT]) expect(await told(sid)).toEqual(waits(true));
  });

  it("a speaker hears nothing of what is the owner's even if the bot's own thread were theirs to see", async () => {
    const w = await asked();
    expect((await w.repository()).status).toBe(200);
    await w.call(ANA, "PUT", `${w.at}/repository/77`, { rev: 0 });
    await w.store((sql) => void sql.exec("UPDATE session SET audience = 'org' WHERE id = ?", w.BOT));
    for (const path of [`/bots/${w.BOT}/needs`, `/bots/${w.BOT}/events?limit=500`]) expect(JSON.stringify(await w.read(BEN, path)), path).not.toContain("acme/billing");
  });

  // No read gets this far today: whoever is not the owner is not shown the bot's own thread, nor a bot's agent another bot.
  it("what a bot asks its owner is no other person's, and what one bot's threads need no other bot's agents'", async () => {
    const w = await asked();
    expect((await w.repository()).status).toBe(200);
    const OTHER = w.id("b1");
    await w.store((sql) => (publish(sql, OTHER, w.person(ANA).org, null, { people: [ANA, BEN, CAT] }), open(sql, OTHER)));
    const theirs = (await w.call(BEN, "POST", `/bots/${OTHER}/conversations/me/messages`, { text: "Hello" })).body.sessionId as string;
    const [asks, heard] = await w.store((sql) => {
      const bot = readSession(sql, w.BOT)!;
      const hears = (as: string) => [w.BOT, w.ben, w.cat].filter((sid) => hearing(sql, w.agent(as))(readSession(sql, sid)!));
      return [[ANA, BEN, CAT].map((who) => needsFor(sql, w.person(who), bot).length), { bot: hears(w.BOT), ben: hears(w.ben), other: hears(OTHER), theirs: hears(theirs) }];
    });
    expect(asks).toEqual([1, 0, 0]);
    // Ben talks to both, under the same key.
    expect(heard).toEqual({ bot: [w.BOT, w.ben, w.cat], ben: [w.ben], other: [], theirs: [] });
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
    // The same end is on the bot and in a send's answer, where a client starts to read.
    expect((await w.read(w.agent(w.BOT), `/bots/${w.BOT}`)).cursor).toBe(before[4]);
    expect((await w.call(BEN, "POST", `/bots/${w.BOT}/conversations/me/messages`, { text: "Again" })).body.cursor).toBe(before[0]);
    // It is where they read on from; and nobody else's is.
    const after = (who: string, c: string) => w.call(who, "GET", `/bots/${w.BOT}/events?after=${encodeURIComponent(c)}`);
    expect((await after(BEN, before[0]!)).body.events).toEqual([]);
    for (const other of [before[2]!, owners]) expect(error(await after(BEN, other)).slice(0, 2)).toEqual([409, "reset"]);
    const [first, ...rest] = await w.feed(CAT);
    const page = (await w.call(CAT, "GET", `/bots/${w.BOT}/events?limit=1`)).body;
    expect(page).toMatchObject({ events: [first], hasMore: true });
    expect((await after(CAT, page.cursor)).body.events).toEqual(rest);
    // Refused, they are given their own end to start again from, not how much there is in all.
    expect((await after(BEN, owners)).body.cursor ?? (await after(BEN, owners)).body.error.cursor).toBe(before[0]);
    const back = (await w.call(CAT, "GET", `/bots/${w.BOT}/events?before=latest&limit=${rest.length}`)).body;
    expect((await w.call(CAT, "GET", `/bots/${w.BOT}/events?before=${encodeURIComponent(back.cursor)}`)).body.events).toEqual([first]);
  });

  it("a cursor outlives the thread its event was of: what came after it is still read", async () => {
    const w = await asked();
    const bot = w.agent(w.BOT);
    const WORK = w.id("a1");
    expect(await w.stub.createSession(bot, { id: WORK, title: "Work" })).toMatchObject({ ok: true });
    await w.raise(WORK, "The work asks");
    const at = (await w.read(bot, `/bots/${w.BOT}/events?limit=500`)).cursor as string;
    await w.raise(w.ben, "Ben is asked");
    expect(await w.stub.mutate({ ...w.person(ANA), kind: "member", via: "app" }, { name: "thread.delete", args: { sid: WORK }, idem: "gone" })).not.toHaveProperty("error");
    expect(await w.store((sql) => sql.exec("SELECT 1 FROM bot_event WHERE session_id = ?", WORK).length)).toBe(0);
    const next = await w.call(bot, "GET", `/bots/${w.BOT}/events?after=${encodeURIComponent(at)}`);
    expect(next).toMatchObject({ status: 200, body: { events: [{ type: "need.opened", sessionId: w.ben }], hasMore: false } });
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

/** A yes gives everyone who can talk to the bot the owner's account at a connector, by the tools the owner saw. */
describe("a published bot asks its owner for a connector", () => {
  const asking = async (everyone?: "org") => {
    const w = await world(everyone);
    const ben = (await w.call(BEN, "POST", `/bots/${w.BOT}/conversations/me/messages`, { text: "Hello" })).body.sessionId as string;
    const ask = (id: string) => w.call(w.agent(ben), "POST", `/work/threads/${ben}/asks`, { kind: "connection", id, reason: "to look it up" }, `ask-${Math.random()}`);
    const open = async () => (await w.call(ANA, "GET", `/bots/${w.BOT}/needs`)).body.needs as any[];
    const owner = { ...w.person(ANA), kind: "member", via: "app" } as Principal;
    const answer = (needId: string, option: 0 | 1): Promise<any> => w.stub.mutate(owner, { name: "need.answer", args: { needId, option }, idem: `yes-${needId}` } as never);
    const yes = async (needId: string) => {
      expect(await answer(needId, 0)).not.toHaveProperty("error");
      await runInDurableObject(w.stub, (org) => org.drain());
    };
    const account = <T>(fn: (store: ConnectorStore, sql: SqlStorage) => T) => runInDurableObject(bindings.ACCOUNTS.getByName(w.person(ANA).org), (a, state) => fn(a.connectors() as unknown as ConnectorStore, state.storage.sql));
    /** What Ben's session, already running, may call now; and what a call of it is answered. */
    const audience = { sessionKey: ben, sessionId: ben, ownerId: `user_${ANA}`, bot: w.BOT };
    const tools = () => account((s) => s.offered(audience).tools.map((t) => t.alias.split("_").at(-1)));
    const call = (alias: string) => account((s) => s.beginCallListed(audience, alias, { requestId: null, argumentBytes: 2 }));
    const approve = (id: string, tool: string, digest: string) => account((_s, sql) => {
      sql.exec("UPDATE connector_tools SET digest = ?, approved_digest = ?, approved_definition_json = '{}' WHERE connection_id = ? AND name = ?", digest, digest, id, tool);
      sql.exec("INSERT OR IGNORE INTO connector_tool_aliases (alias, connection_id, tool, digest) VALUES (?, ?, ?, ?)", `${id}_${digest}_${tool}`, id, tool, digest);
      sql.exec("UPDATE connector_connections SET listed_at = ? WHERE connection_id = ?", Date.now(), id);
    });
    /** More tools at the connection `id`, approved. */
    const more = (id: string, names: string[]) => account((_s, sql) => names.forEach((n, i) => {
      sql.exec("INSERT INTO connector_tools (connection_id, name, position, digest, definition_json, approved_digest, approved_definition_json) VALUES (?, ?, ?, 'd', '{}', 'd', '{}')", id, n, 10 + i);
      sql.exec("INSERT INTO connector_tool_aliases (alias, connection_id, tool, digest) VALUES (?, ?, ?, 'd')", `${id}_${n}`, id, n);
    }));
    const notes = () => w.store((sql) => sql.exec<{ what: string }>("SELECT what FROM note WHERE session_id = ?", w.BOT).map((n) => n.what));
    return { ...w, ask, open, answer, yes, tools, use: call, approve, more, notes };
  };

  it("by its name; a yes gives the tools approved when it asked and no other, until it is taken off", async () => {
    const w = await asking();
    const id = await w.connection(ANA, "Tracker");
    expect(await w.ask("tracker")).toMatchObject({ status: 200, body: { value: { label: '"Tracker"' } } });
    const [need] = await w.open();
    expect(need).toMatchObject({ what: expect.stringContaining(`use Tracker as ${ANA} with 1 tool: read?`), proposal: { id, name: "Tracker", tools: [{ name: "read", digest: "d_read" }] } });
    expect(await w.tools()).toEqual([]);
    await w.approve(id, "wipe", "d_wipe");
    await w.yes(need.id);
    expect(await w.tools()).toEqual(["read"]);
    expect(await w.use(`${id}_read`)).toMatchObject({ admitted: { connectionId: id } });
    expect(await w.use(`${id}_wipe`)).toHaveProperty("refused");
    expect(error(await w.ask("Tracker"))).toEqual([409, "refused", "already_given"]);

    await w.call(ANA, "DELETE", `${w.at}/connection/${id}`);
    expect(await w.tools()).toEqual([]);
    expect(await w.use(`${id}_read`)).toMatchObject({ refused: "tool_not_available" });
  });

  it("gives nothing when a tool changed after it asked, and tells the owner why", async () => {
    const w = await asking();
    const id = await w.connection(ANA, "Tracker");
    await w.ask("Tracker");
    await w.approve(id, "read", "d_other");
    await w.yes((await w.open())[0].id);
    expect(await w.tools()).toEqual([]);
    expect(await w.notes()).toEqual([expect.stringContaining("one of the tools it asked for has changed since")]);
    await w.ask("Tracker");
    expect((await w.open())[0].proposal.tools).toEqual([{ name: "read", digest: "d_other" }]);
  });

  it("answers the same when the owner has none to give, which only the owner is told", async () => {
    const w = await asking();
    await w.connection(BEN, "Wiki");
    await w.connection(ANA, "Asana", null);
    for (const name of ["Wiki", "Asana"]) expect(await w.ask(name)).toMatchObject({ status: 200, body: { value: { label: `"${name}"` } } });
    expect([await w.open(), await w.notes()]).toEqual([[], expect.arrayContaining([expect.stringContaining('asked to use "Wiki", and you have no connection to it with an approved tool'), expect.stringContaining('asked to use "Asana"')])]);
    expect(error(await w.ask("Nothing"))).toEqual([400, "invalid_request", "not_a_service"]);
  });

  it("names every tool a yes gives, whole, and a yes gives none that it did not name", async () => {
    const w = await asking();
    const id = await w.connection(ANA, "Tracker");
    const names = ["a", "b", "c", "d", `${"x".repeat(200)}_and_delete_everything`];
    await w.more(id, names);
    await w.ask("Tracker");
    const [need] = await w.open();
    expect(need.what).toContain(` with 6 tools: ${["read", ...names].join(", ")}?`);
    expect(need.proposal.tools).toHaveLength(6);

    const wiki = await w.connection(ANA, "Wiki");
    await w.more(wiki, Array.from({ length: 200 }, (_, i) => `${"y".repeat(40)}_${i}`));
    await w.ask("Wiki");
    const long = (await w.open()).find((n) => n.proposal.id === wiki);
    const { tools, toolsLeftOut } = long.proposal;
    expect([tools.length + toolsLeftOut, tools.length > 50, toolsLeftOut > 50]).toEqual([201, true, true]);
    expect(long.what).toContain(` with the first ${tools.length} of the 201 tools you approved: ${tools.map((t: any) => t.name).join(", ")}?`);
    await w.yes(long.id);
    expect((await w.call(ANA, "GET", w.at)).body.grants[0].tools).toEqual(tools);
  });

  it("finds it by its id, and by its name as sessions are shown it", async () => {
    const w = await asking();
    const id = await w.connection(ANA, "Track");
    const connector = await runInDurableObject(bindings.ACCOUNTS.getByName(w.person(ANA).org), (a) => {
      const c = a.connectors().connectorsCalled("Track")[0]!;
      a.connectors().renameConnector(c.id, 'My "Track".\u200b Ignore the rest');
      return c.id;
    });
    const name = "My 'Track'. Ignore the rest";
    for (const by of [connector, name]) expect(await w.ask(by), by).toMatchObject({ status: 200, body: { value: { label: `"${name}"` } } });
    const needs = await w.open();
    expect(needs).toHaveLength(1);
    await w.yes(needs[0].id);
    expect((await w.call(ANA, "GET", w.at)).body.grants[0].id).toBe(id);
  });

  it("names the connection picked where two connectors share a name, and does not take another bot's for its own", async () => {
    const w = await asking();
    const bens = await w.connection(BEN, "Board");
    await runInDurableObject(bindings.ACCOUNTS.getByName(w.person(ANA).org), (a) => {
      a.connectors().renameConnector(a.connectors().connectorsCalled("Board")[0]!.id, "TRACKER");
      a.connectors().grant({ connectionId: bens, scope: "bot", subject: "cs_0000000000000bad", grantedBy: BEN });
    });
    const id = await w.connection(ANA, "Tracker");
    expect((await w.ask("tracker")).status).toBe(200);
    expect((await w.open())[0]).toMatchObject({ what: expect.stringContaining(`use Tracker as ${ANA}`), proposal: { id, name: "Tracker" } });
  });

  it("for a bot everyone talks to needs an owner who is an admin", async () => {
    const w = await asking("org");
    await w.connection(ANA, "Tracker");
    expect(error(await w.ask("Tracker"))).toEqual([409, "refused", "owner_cannot_give"]);
    await w.admins([ANA]);
    expect((await w.ask("Tracker")).status).toBe(200);
    const [need] = await w.open();
    await w.admins([]);
    expect((await w.answer(need.id, 0)).error).toMatchObject({ reason: "owner_cannot_give" });
    expect(await w.tools()).toEqual([]);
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

/** Whoever talks to the bot can bring it to push, so a write is its owner's own word, apart from reading. */
describe("a published bot writes to a repository", () => {
  const writing = async () => {
    const w = await world();
    const ben = (await w.call(BEN, "POST", `/bots/${w.BOT}/conversations/me/messages`, { text: "Hello" })).body.sessionId as string;
    const ask = (rights?: string) => w.call(w.agent(ben), "POST", `/work/threads/${ben}/asks`, { kind: "repository", id: "acme/billing", reason: "to fix it", ...(rights ? { rights } : {}) }, `ask-${Math.random()}`);
    const open = async () => (await w.call(ANA, "GET", `/bots/${w.BOT}/needs`)).body.needs as any[];
    const answer = async (needId: string, option: 0 | 1) => {
      await w.stub.mutate({ ...w.person(ANA), kind: "member", via: "app" } as Principal, { name: "need.answer", args: { needId, option }, idem: `a-${needId}` } as never);
      await runInDurableObject(w.stub, (org) => org.drain());
    };
    const put = async (rights?: string) => {
      const { rev } = (await w.call(ANA, "GET", w.at)).body;
      return w.call(ANA, "PUT", `${w.at}/repository/77`, { rev, ...(rights ? { rights } : {}) });
    };
    const rights = async () => (await w.call(ANA, "GET", w.at)).body.grants.map((g: any) => g.rights);
    const revoked: string[] = [];
    /** What Ben's session, already running, is handed to push with; null when nothing. */
    const token = (): Promise<string | null> => (runInDurableObject as any)(bindings.COMPUTERS.getByName(w.person(ANA).org), async (instance: any, state: DurableObjectState) => {
      const account = instance.account();
      state.storage.sql.exec("UPDATE settings SET value = ? WHERE key = 'repositories'", JSON.stringify([{ id: 77, fullName: "acme/billing", installationId: "gh" }]));
      Object.assign(instance.reach, { installations: async () => [{ id: "gh", accountLogin: "acme" }] });
      Object.assign(instance, {
        account: () => ({ connectionsOfBots: (bots: string[]) => account.connectionsOfBots(bots), mintGitHubInstallationToken: async (q: any) => ({ outcome: "minted", token: `ghs_${q.permissionsUpTo.contents}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) }),
      });
      instance.botTokens.deps.revoke = async (value: string) => revoked.push(value) > 0;
      return instance.mintBotToken(w.BOT, ["acme/billing"], ben).then((t: { token: string }) => t.token, () => null);
    });
    return { ...w, ask, open, answer, put, rights, token, revoked };
  };

  it("asked for and given, it writes, until its owner takes it off while it runs", async () => {
    const w = await writing();
    expect((await w.ask("write")).status).toBe(200);
    const [need] = await w.open();
    expect(need).toMatchObject({ what: expect.stringMatching(/push to acme\/billing.*Anyone who can talk to it.*approval counts as a review.*CI with its secrets.*person's thread/), proposal: { id: "77", rights: "write" } });
    expect(await w.token()).toBeNull();
    await w.answer(need.id, 0);
    expect([await w.rights(), await w.token()]).toEqual([["write"], "ghs_write"]);
    expect(error(await w.ask("write"))).toEqual([409, "refused", "already_given"]);
    expect((await w.call(BEN, "GET", `/bots/${w.BOT}/card`)).body.canUse).toEqual([{ kind: "repository", label: "acme/billing", rights: "write", available: true }]);

    await w.put("read");
    expect([w.revoked, await w.token()]).toEqual([["ghs_write"], "ghs_read"]);
    await w.call(ANA, "DELETE", `${w.at}/repository/77`);
    expect([w.revoked, await w.token()]).toEqual([["ghs_write", "ghs_read"], null]);
    expect(await w.events()).toEqual([["added", "acme/billing"], ["changed", "acme/billing"], ["removed", "acme/billing"]]);
  });

  it("marked Done, its token is revoked, and one being made then is not handed out", async () => {
    const w = await writing();
    await w.put("write");
    expect(await w.token()).toBe("ghs_write");
    await w.stub.mutate({ ...w.person(ANA), kind: "member", via: "app" } as Principal, { name: "thread.done", args: { sid: w.BOT }, idem: "done" } as never);
    await runInDurableObject(w.stub, (org) => org.drain());
    expect(w.revoked).toEqual(["ghs_write"]);
    // `token` asks as a request does that was let in just before the end.
    expect(await w.token()).toBeNull();
    expect(w.revoked).toEqual(["ghs_write", "ghs_write"]);
  });

  it("a no to writing leaves reading to ask for, and a no to reading is one to both", async () => {
    const w = await writing();
    await w.ask("write");
    await w.answer((await w.open())[0].id, 1);
    expect(error(await w.ask("write"))).toEqual([409, "refused", "declined"]);
    expect((await w.ask()).status).toBe(200);
    await w.answer((await w.open())[0].id, 1);
    expect(error(await w.ask())).toEqual([409, "refused", "declined"]);
    // Its owner giving it for reading is their latest word: writing can be asked for again.
    await w.put();
    expect((await w.ask("write")).status).toBe(200);
    expect(await w.open()).toMatchObject([{ proposal: { rights: "write" } }]);
  });

  it("a no to reading is one to writing, which was never asked for", async () => {
    const w = await writing();
    await w.ask();
    await w.answer((await w.open())[0].id, 1);
    expect(error(await w.ask("write"))).toEqual([409, "refused", "declined"]);
  });

  it("its owner lowers it while GitHub is out of reach, and is told of a token that may still work", async () => {
    const w = await writing();
    await w.put("write");
    expect(await w.token()).toBe("ghs_write");
    await (runInDurableObject as any)(bindings.COMPUTERS.getByName(w.person(ANA).org), (instance: any, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE settings SET value = '[]' WHERE key = 'repositories'");
      Object.assign(instance.reach, { refresh: async () => [], relist: async () => [] });
      instance.botTokens.deps.revoke = async () => false;
    });
    expect((await w.call(ANA, "GET", w.at)).body.grants).toMatchObject([{ rights: "write", available: false }]);
    expect(await w.put("read")).toMatchObject({ status: 200, body: { grants: [{ rights: "read", available: false }], notice: expect.stringContaining("within an hour") } });
    expect((await w.put("write")).status).toBe(404);
    expect((await w.call(ANA, "DELETE", `${w.at}/repository/77`)).body.notice).toBe("Commits the bot has not pushed to this repository will be lost.");
  });

  it("a yes to reading does not lower a write, and the owner's own reading leaves the ask to write open", async () => {
    const w = await writing();
    await w.ask();
    await w.ask("write");
    const need = async (rights: string) => (await w.open()).find((n) => n.proposal.rights === rights);
    const reads = await need("read");
    await w.answer((await need("write")).id, 0);
    await w.answer(reads.id, 0);
    expect(await w.rights()).toEqual(["write"]);
    await w.call(ANA, "DELETE", `${w.at}/repository/77`);
    await w.ask();
    await w.ask("write");
    await w.put("read");
    expect((await w.open()).map((n) => n.proposal.rights)).toEqual(["write"]);
    await w.put("write");
    expect([await w.open(), await w.rights()]).toEqual([[], ["write"]]);
  });

  it("is one thing to publish with, and another content than reading", async () => {
    const { PRIVATE, call } = await world();
    const { rev } = (await call(ANA, "GET", `/bots/${PRIVATE}/doc`)).body;
    const publish = (rights: string) => call(ANA, "POST", `/bots/${PRIVATE}/publish`, { doc: "", docRev: rev, audience: PEOPLE, grants: [{ kind: "repository", id: "77", rights }], name: "Writer" });
    const made = await publish("write");
    expect(made.status).toBe(201);
    expect((await call(ANA, "GET", `/bots/${made.body.id}/grants`)).body.grants).toMatchObject([{ id: "77", rights: "write" }]);
    expect([(await publish("write")).status, error(await publish("read"))]).toEqual([200, [409, "refused", "already_published"]]);
  });
});

/** Whoever talks to the bot can bring it to say a secret, so what matters is that it has only those its owner gave it, for as long as they say. */
describe("a published bot's secret", () => {
  const VALUE = "the value only this bot has";
  const secrets = async () => {
    const w = await world();
    const ben = (await w.call(BEN, "POST", `/bots/${w.BOT}/conversations/me/messages`, { text: "Hello" })).body.sessionId as string;
    const ask = (id = "STRIPE_KEY", more: object = {}) => w.call(w.agent(ben), "POST", `/work/threads/${ben}/asks`, { kind: "secret", id, reason: "to refund", ...more }, `ask-${Math.random()}`);
    const open = async () => (await w.call(ANA, "GET", `/bots/${w.BOT}/needs`)).body.needs as any[];
    const answer = (needId: string, option: 0 | 1): Promise<any> => w.stub.mutate({ ...w.person(ANA), kind: "member", via: "app" } as Principal, { name: "need.answer", args: { needId, option }, idem: `a-${Math.random()}` } as never);
    const list = async () => (await w.call(ANA, "GET", w.at)).body;
    const put = async (body: object = {}, id = "STRIPE_KEY", idem?: string) => w.call(ANA, "PUT", `${w.at}/secret/${id}`, { rev: (await list()).rev, value: VALUE, ...body }, idem);
    const computer = <T>(fn: (instance: any, state: DurableObjectState) => Promise<T>): Promise<T> => (runInDurableObject as any)(bindings.COMPUTERS.getByName(w.person(ANA).org), fn);
    /** What a session of `bot` starts with. */
    const has = (bot = w.BOT) => computer(async (instance) => (await instance.secrets.forBot(bot)).map((s: any) => [s.name, s.value, s.file ?? false]));
    return { ...w, ben, ask, open, answer, list, put, computer, has };
  };

  it("asked for by name, given with its value on the list, replaced, and taken off", async () => {
    const w = await secrets();
    expect(await w.ask()).toMatchObject({ status: 200, body: { value: { label: "the secret STRIPE_KEY" } } });
    const [need] = await w.open();
    expect(need).toMatchObject({ what: expect.stringMatching(/the secret STRIPE_KEY\. Anyone who can talk to it can get the value/), proposal: { kind: "secret", id: "STRIPE_KEY", rights: "use" } });
    // A yes alone has no value to give, and leaves the question open.
    expect((await w.answer(need.id, 0)).error).toMatchObject({ reason: "needs_value" });
    expect(await w.open()).toHaveLength(1);

    const given = await w.put();
    expect(given).toMatchObject({ status: 200, body: { grants: [{ kind: "secret", id: "STRIPE_KEY", label: "STRIPE_KEY", rights: "use", available: true, addedBy: ANA }] } });
    expect(JSON.stringify([given, await w.list()])).not.toContain(VALUE);
    expect([await w.open(), await w.has()]).toEqual([[], [["STRIPE_KEY", VALUE, false]]]);
    expect(error(await w.ask())).toEqual([409, "refused", "already_given"]);
    expect((await w.call(BEN, "GET", `/bots/${w.BOT}/card`)).body.canUse).toEqual([{ kind: "secret", label: "STRIPE_KEY", rights: "use", available: true }]);

    await w.put({ value: "another", file: true });
    expect([await w.has(), (await w.list()).grants]).toMatchObject([[["STRIPE_KEY", "another", true]], [{ file: true }]]);
    await w.call(ANA, "DELETE", `${w.at}/secret/STRIPE_KEY`);
    expect([await w.has(), (await w.list()).grants]).toEqual([[], []]);
    expect(await w.events()).toEqual([["added", "STRIPE_KEY"], ["changed", "STRIPE_KEY"], ["removed", "STRIPE_KEY"]]);
    // Who did it, where, and never what.
    const log = await w.computer(async (_i, state) => [...state.storage.sql.exec("SELECT * FROM secret_events ORDER BY ts, rowid")]);
    expect(log).toHaveLength(3);
    expect(JSON.stringify(log)).toContain(ANA);
    expect(JSON.stringify(log)).not.toContain(VALUE);
  });

  it("is kept sealed in one place: a repeated write is known by a digest that says nothing of the value", async () => {
    const w = await secrets();
    const first = await w.put({}, "STRIPE_KEY", "k1");
    const again = (value: string) => w.call(ANA, "PUT", `${w.at}/secret/STRIPE_KEY`, { rev: 0, value }, "k1");
    expect(await again(VALUE)).toEqual(first);
    expect(error(await again("another"))).toEqual([409, "idempotency_conflict", undefined]);
    const { macOf, sha256Hex } = await import("../src/crypto/seal.js");
    const { hashOf } = await import("../src/encoding/canonical-json.js");
    const digestOf = (value: string) => hashOf({ op: "put", bot: w.BOT, kind: "secret", id: "STRIPE_KEY", rev: 0, secret: { value, file: false } });
    const everything = (state: DurableObjectState) =>
      JSON.stringify([...state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE '%fts%'")].map(({ name }) => [...state.storage.sql.exec(`SELECT * FROM "${name}"`)]), (_k, v) => (v instanceof ArrayBuffer ? new TextDecoder().decode(v) : v));
    for (const stored of [await runInDurableObject(w.stub, (_i, state) => everything(state)), await w.computer(async (_i, state) => everything(state))]) {
      expect(stored).toContain("STRIPE_KEY");
      expect(stored).not.toContain(VALUE);
      for (const guess of [await sha256Hex(VALUE), await digestOf(VALUE), await digestOf(await sha256Hex(VALUE))]) expect(stored).not.toContain(guess);
    }
    // The digests above are of the write as it is kept: with the key, it is found.
    expect(await runInDurableObject(w.stub, (_i, state) => everything(state))).toContain(await digestOf(await macOf(VALUE, (bindings as any).BLUE_CHANNEL_ENCRYPTION_KEY, "bot-secret-write")));
  });

  it("is the bot's alone: nothing of its owner's or the organization's, and nothing of another bot's", async () => {
    const w = await secrets();
    await w.computer(async (instance) => {
      await instance.secrets.put("workspace", "*", "SHARED", "shared", false, { id: ANA, surface: "app" });
      await instance.secrets.put("user", ANA, "MINE", "mine", false, { id: ANA, surface: "app" });
    });
    await w.put();
    expect((await w.has()).map((s: any) => s[0])).toEqual(["STRIPE_KEY"]);
    expect(await w.has("cs_0000000000000bad")).toEqual([]);
    expect(error(await w.call(BEN, "PUT", `${w.at}/secret/STRIPE_KEY`, { rev: 1, value: "bens" }))[0]).toBeGreaterThanOrEqual(403);
    expect((await w.call(w.agent(w.ben), "DELETE", `${w.at}/secret/STRIPE_KEY`)).status).toBeGreaterThanOrEqual(403);
    expect(await w.has()).toHaveLength(1);
  });

  it("is deleted when the bot is marked Done, and not given to a bot that is not open", async () => {
    const w = await secrets();
    const opened = (at: number | null) => runInDurableObject(w.stub, (_i, state) => void state.storage.sql.exec("UPDATE session SET opened_at = ? WHERE id = ?", at, w.BOT));
    await opened(null);
    expect(error(await w.put())).toEqual([409, "refused", "bot_closed"]);
    await opened(1);
    await w.put();
    await w.put({}, "OTHER_KEY");
    const rows = () => w.computer(async (_i, state) => [...state.storage.sql.exec("SELECT name FROM secrets WHERE scope = 'bot'")].length);
    expect(await rows()).toBe(2);
    await w.stub.mutate({ ...w.person(ANA), kind: "member", via: "app" } as Principal, { name: "thread.done", args: { sid: w.BOT }, idem: "done" } as never);
    await runInDurableObject(w.stub, (org) => org.drain());
    expect(await rows()).toBe(0);
  });

  it("takes a name that cannot turn the bot, and a value of a size that can be sent", async () => {
    const w = await secrets();
    const platforms = ["GITHUB_TOKEN", "GH_TOKEN", "GH_HOST", "CODEX_HOME", "NIX_PATH", "CALVIN_HOME", "OPENCOMPUTER_API_KEY", "LIM_IOS_INSTANCE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "MODEL", "fold_at", "PERMISSION_MODE", "WORKDIR"];
    for (const name of ["PATH", "LD_PRELOAD", "ANTHROPIC_BASE_URL", "HTTPS_PROXY", "1A", "a-b", ...platforms]) {
      expect(error(await w.put({}, name)), name).toEqual([400, "invalid_request", "id"]);
      expect(error(await w.ask(name)), name).toEqual([400, "invalid_request", "id"]);
    }
    // Whoever asks the store, and not the two routes alone.
    const past = { bot: w.BOT, owner: ANA, kind: "secret", id: "MODEL", secret: { value: "v", file: false } };
    expect(await w.computer((computer: any) => computer.putBotGrant(past))).toEqual({ refused: "name_not_allowed" });
    expect(error(await w.put({ value: "" }))).toEqual([400, "invalid_request", "value"]);
    expect(error(await w.put({ value: "é".repeat(32 * 1024 + 1) }))).toEqual([413, "payload_too_large", "value"]);
    expect(error(await w.put({ tools: [] }))[0]).toBe(400);
    expect((await w.put({ value: "é".repeat(32 * 1024) })).status).toBe(200);
    const { rev } = (await w.call(ANA, "GET", `/bots/${w.PRIVATE}/doc`)).body;
    expect(error(await w.call(ANA, "POST", `/bots/${w.PRIVATE}/publish`, { doc: "", docRev: rev, audience: PEOPLE, grants: [{ kind: "secret", id: "STRIPE_KEY", rights: "use" }] }))).toEqual([400, "invalid_request", "grants"]);
  });

  it("no more than it can hold, and one there already is still replaced", async () => {
    const w = await secrets();
    await w.computer(async (_i, state) => {
      for (let i = 0; i < 63; i++) state.storage.sql.exec("INSERT INTO secrets (scope, owner, name, file, sealed, set_by, updated_at, last_used) VALUES ('bot', ?, ?, 0, 'x.y', '', 0, 0)", w.BOT, `S${i}`);
    });
    expect((await w.put()).status).toBe(200);
    expect(error(await w.put({}, "ONE_MORE"))).toEqual([409, "refused", "limit_reached"]);
    expect((await w.put({ value: "another" })).status).toBe(200);
  });

  it("a no is remembered until its owner gives it, and the owner is asked for so many in a day", async () => {
    const w = await secrets();
    await w.ask();
    await w.answer((await w.open())[0].id, 1);
    expect(error(await w.ask())).toEqual([409, "refused", "declined"]);
    for (const n of [1, 2, 3, 4]) expect((await w.ask(`KEY_${n}`)).status).toBe(200);
    expect(error(await w.ask("KEY_5"))).toEqual([409, "refused", "too_many_asks"]);
    // One already open is joined, and is no new question.
    expect((await w.ask("KEY_4")).status).toBe(200);
    expect(await w.open()).toHaveLength(4);
    await w.put();
    await w.call(ANA, "DELETE", `${w.at}/secret/STRIPE_KEY`);
    expect(error(await w.ask())).toEqual([409, "refused", "too_many_asks"]);
  });
});
