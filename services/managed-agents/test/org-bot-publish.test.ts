import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { ComputerRpc } from "../src/actors/computer/contract.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { nextCheckIn } from "../src/actors/org/check-in.js";
import { docOf } from "../src/actors/org/mutations/doc.js";
import { openPublished, type Publish } from "../src/actors/org/publish.js";
import { readSession } from "../src/actors/org/records.js";
import { transact } from "../src/actors/org/tx.js";
import { NOBODY } from "../src/auth/principal.js";
import { ANA, BEN, bindings, CAT, error, PEOPLE, world } from "./bot-world.js";

vi.setConfig({ testTimeout: 30_000 });

/**
 * Publishing a bot (design 031 4). It hands a member's connections and text to others, in several steps that can each
 * fail: that nobody else may do it, that nothing is reachable before all of it is there, and that a lost answer never
 * makes a second bot is what is checked. From the request to the rows, through the real route and stores.
 */
const DOC = "# Releases\n\nSay what shipped.";

async function private_() {
  const w = await world();
  const put = await w.call(ANA, "PUT", `/bots/${w.PRIVATE}/doc`, { text: "Private: Ben is leaving in May.", baseRev: 0 });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  const rev = put.body.rev as number;
  const body = (over: object = {}) => ({ doc: DOC, docRev: rev, audience: PEOPLE, grants: [{ kind: "repository", id: "77", rights: "read" }], ...over });
  const publish = (over: object = {}, key?: string, as: Parameters<typeof w.call>[0] = ANA) => w.call(as, "POST", `/bots/${w.PRIVATE}/publish`, body(over), key);
  const made = () => w.store((sql) => sql.exec<{ id: string; opened_at: number | null }>("SELECT id, opened_at FROM session WHERE published_from = ? ORDER BY created_at, id", w.PRIVATE));
  const told = async () => (await w.call(ANA, "GET", `/bots/${w.PRIVATE}/events?types=bot.published`)).body.events.map((e: any) => e.data);
  /** When the next publish writes its first entry, what was asked for having been found good, `fn` happens; what it returns is the store's answer. */
  const meanwhile = (fn: (org: OrgDurableObject) => Promise<Awaited<ReturnType<ComputerRpc["putBotGrant"]>> | void>) =>
    runInDurableObject(w.stub, (org) => {
      const { out } = org;
      org.out = {
        ...out,
        computer: (machine) =>
          new Proxy(out.computer(machine), {
            get: (real, method: "putBotGrant") => async (...args: Parameters<ComputerRpc["putBotGrant"]>) => {
              if (method !== "putBotGrant") return (real[method] as (...a: unknown[]) => unknown)(...args);
              org.out = out;
              return (await fn(org)) ?? real.putBotGrant(...args);
            },
          }),
      };
    });
  /** A bot left closed: an entry was good when it was asked about, and not when it was written. */
  const leave = async (over: object = {}): Promise<string> => {
    await meanwhile(async () => ({ refused: "no_approved_tools" }));
    const r = await publish(over);
    expect(error(r)).toEqual([409, "refused", "no_approved_tools"]);
    return r.body.error.bot;
  };
  return { ...w, rev, publish, made, told, meanwhile, leave };
}

describe("publishing a bot", () => {
  it("makes a second one with what was sent and nothing else, that those named can talk to", async () => {
    const { PRIVATE, call, connection, publish, told } = await private_();
    const linear = await connection(ANA, "Linear");
    const r = await publish({ name: "Releases", grants: [{ kind: "repository", id: "77", rights: "read" }, { kind: "connection", id: linear, rights: "use", tools: [{ name: "read", digest: "d_read" }] }] });
    expect(r).toMatchObject({ status: 201, body: { name: "Releases", state: "published", audience: PEOPLE, publishedFrom: PRIVATE } });
    // Its address, from wherever the caller has this API.
    expect(r.at).toBe(`/bots/${r.body.id}`);
    const id = r.body.id as string;
    expect(id).not.toBe(PRIVATE);
    expect((await call(ANA, "GET", `/bots/${id}/doc`)).body).toMatchObject({ text: DOC, rev: 1 });
    expect((await call(ANA, "GET", `/bots/${id}/grants`)).body.grants.map((g: any) => g.id).sort()).toEqual(["77", linear].sort());
    expect((await call(BEN, "GET", `/bots/${id}/card`)).status).toBe(200);
    expect((await call(BEN, "POST", `/bots/${id}/conversations/me/messages`, { text: "Hi" })).status).toBe(202);
    expect((await call(CAT, "POST", `/bots/${id}/conversations/me/messages`, { text: "Hi" })).status).toBe(404);
    // The private one goes on as it was, and says which bot it was published as.
    expect((await call(ANA, "GET", `/bots/${PRIVATE}`)).body).toMatchObject({ state: "private", publishedAs: id, endedAt: null });
    expect((await call(ANA, "GET", `/bots/${PRIVATE}/doc`)).body.text).toContain("Ben is leaving");
    expect((await call(BEN, "GET", `/bots/${PRIVATE}`)).status).toBe(404);
    expect(await told()).toEqual([{ bot: id, name: "Releases" }]);
  });

  it("whose answer was lost is the same bot: by its key, by its content once the key is gone, and after the Doc moved", async () => {
    const { PRIVATE, call, publish, made, told, rev } = await private_();
    const first = await publish({}, "p-1");
    expect(first.status).toBe(201);
    expect(await publish({}, "p-1")).toEqual(first);
    expect(error(await publish({ doc: "Other" }, "p-1"))).toEqual([409, "idempotency_conflict", undefined]);
    await call(ANA, "PUT", `/bots/${PRIVATE}/doc`, { text: "Moved on.", baseRev: rev });
    const again = await publish({}, "p-2");
    expect([again.status, again.body.id]).toEqual([200, first.body.id]);
    expect(await made()).toHaveLength(1);
    expect(await told()).toHaveLength(1);
  });

  it("two at once make one bot", async () => {
    const { publish, made } = await private_();
    const [a, b] = await Promise.all([publish({}, "p-1"), publish({}, "p-2")]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    expect(await made()).toHaveLength(1);
  });

  it("is a second bot only under another name", async () => {
    const { PRIVATE, call, publish, made } = await private_();
    const first = (await publish()).body.id;
    const other = await publish({ doc: "Other" });
    expect(error(other)).toEqual([409, "refused", "already_published"]);
    expect(other.body.error.bot).toBe(first);
    const second = await publish({ doc: "Other", name: "Sales" });
    expect(second.status).toBe(201);
    expect((await publish({ doc: "Other", name: "Sales" })).body.id).toBe(second.body.id);
    expect(error(await publish({ doc: "Third", name: "Sales" }))).toEqual([409, "refused", "already_published"]);
    expect(await made()).toHaveLength(2);
    expect((await call(ANA, "GET", `/bots/${PRIVATE}`)).body.publishedAs).toBe(second.body.id);
  });

  it("leaves nothing of a request with a wrong entry or person, and says which", async () => {
    const { call, connection, service, publish, made } = await private_();
    const use = (id: string, more: object = {}) => ({ kind: "connection", id, rights: "use", ...more });
    const repository = (id: string) => ({ kind: "repository", id, rights: "read" });
    const [linear, a, b] = [await connection(ANA, "Linear"), await service(ANA, "con_a", "Acme"), await service(ANA, "con_b", "Acme")];
    const cases = [
      [repository("99"), 404, "not_found", undefined],
      [repository("acme/billing"), 404, "not_found", undefined],
      [use("con_none"), 404, "not_found", undefined],
      [use(await connection(BEN, "Notion")), 404, "not_found", undefined],
      [use(await connection(ANA, "Asana", null)), 409, "refused", "no_approved_tools"],
      [use(linear, { tools: [{ name: "wipe", digest: "d_wipe" }] }), 409, "refused", "tool_not_approved"],
      [use(a), 409, "refused", "same_account"],
    ] as const;
    for (const [entry, ...why] of cases) {
      const r = await publish({ grants: [repository("77"), entry, ...(entry.id === a ? [use(b)] : [])] });
      expect(error(r), entry.id).toEqual(why);
      expect(r.body.error.grant).toEqual({ kind: entry.kind, id: entry.id });
      expect(r.body.error.bot).toBeUndefined();
    }
    const stranger = await publish({ audience: { people: [BEN, "usr_zzz"] } });
    expect(error(stranger)).toEqual([400, "invalid_request", "unknown_member"]);
    expect(stranger.body.error.message).toContain("usr_zzz");
    // By the id it was sent as, which may be the dashboard's.
    expect((await publish({ audience: { people: [BEN, "user_zzz"] } })).body.error.message).toContain("user_zzz ");
    expect(await made()).toEqual([]);
    expect((await call(ANA, "GET", "/bots?archived=all")).body.bots).toHaveLength(2);
    // With nobody named it is its owner's to talk to, until they add someone.
    expect(await publish({ audience: { people: [] } })).toMatchObject({ status: 201, body: { audience: { people: [] } } });
  });

  it("lets in no one who is no member later either, asks of nobody who was in already, and waits when it cannot ask", async () => {
    const { BOT, call, publish, made, stub } = await private_();
    const audience = (people: string[]) => call(ANA, "PATCH", `/bots/${BOT}`, { audience: { people } });
    expect(error(await audience([ANA, BEN, "usr_zzz"]))).toEqual([400, "invalid_request", "unknown_member"]);
    const asked: string[][] = [];
    await runInDurableObject(stub, (org) => void (org.out = { ...org.out, members: async (people) => (asked.push(people), []) }));
    expect((await audience([BEN])).status).toBe(200);
    expect(asked).toEqual([]);
    expect(error(await audience([BEN, CAT]))).toEqual([400, "invalid_request", "unknown_member"]);
    expect(asked).toEqual([[CAT]]);
    await runInDurableObject(stub, (org) => void (org.out = { ...org.out, members: async () => { throw new Error("down"); } }));
    expect(error(await audience([BEN, CAT]))).toEqual([503, "unavailable", undefined]);
    expect(error(await publish())).toEqual([503, "unavailable", undefined]);
    expect(await made()).toEqual([]);
  });

  it("stays closed when an entry is refused as it is written, naming it, and the next publish finishes that bot as it asks", async () => {
    const { PRIVATE, call, connection, publish, made, told, store, meanwhile } = await private_();
    const linear = await connection(ANA, "Linear");
    await meanwhile(async () => ({ refused: "not_found" }));
    const refused = await publish({ audience: { people: [CAT] }, doc: "First try" }, "p-1");
    expect(error(refused)).toEqual([404, "not_found", undefined]);
    expect(refused.body.error.grant).toEqual({ kind: "repository", id: "77" });
    const [left] = await made();
    expect(left!.opened_at).toBeNull();
    // Its owner is told which it is, and that it is not published yet.
    expect(refused.body.error.bot).toBe(left!.id);
    expect((await call(ANA, "GET", `/bots/${left!.id}`)).body.state).toBe("publishing");
    expect((await call(ANA, "GET", "/bots")).body.bots.find((b: any) => b.id === left!.id).state).toBe("publishing");
    // Nobody reaches it, nothing wakes it, and nothing says that it is published.
    for (const who of [ANA, CAT]) expect([404, 409]).toContain((await call(who, "POST", `/bots/${left!.id}/conversations/me/messages`, { text: "Hi" })).status);
    expect((await call(CAT, "GET", `/bots/${left!.id}/card`)).status).toBe(404);
    expect(await store((sql) => nextCheckIn(sql, readSession(sql, left!.id)!))).toBeNull();
    expect((await call(ANA, "GET", `/bots/${PRIVATE}`)).body.publishedAs).toBeNull();
    expect(await told()).toEqual([]);

    // Refused before it is gone on with, it is named too: it is still there.
    const wrong = await publish({ grants: [{ kind: "repository", id: "99", rights: "read" }] });
    expect([wrong.status, wrong.body.error.bot]).toEqual([404, left!.id]);

    const done = await publish({ grants: [{ kind: "connection", id: linear, rights: "use" }] }, "p-2");
    expect(done).toMatchObject({ status: 201, body: { id: left!.id, audience: PEOPLE } });
    expect((await call(ANA, "GET", `/bots/${left!.id}/grants`)).body.grants.map((g: any) => g.id)).toEqual([linear]);
    expect((await call(ANA, "GET", `/bots/${left!.id}/doc`)).body).toMatchObject({ text: DOC, rev: 1 });
    // What the first try had written is nowhere.
    expect(await store((sql) => sql.exec("SELECT rev, text FROM doc_rev WHERE track_id = ?", docOf(sql, readSession(sql, left!.id)!).key))).toEqual([{ rev: 1, text: DOC }]);
    expect((await call(CAT, "GET", `/bots/${left!.id}/card`)).status).toBe(404);
    expect(await told()).toHaveLength(1);
  });

  it("keeps no revision of an earlier try's Doc, also when it is finished with none", async () => {
    const { publish, leave, store } = await private_();
    const id = await leave({ doc: "First try" });
    const revisions = () => store((sql) => sql.exec("SELECT rev, text FROM doc_rev WHERE track_id = ?", docOf(sql, readSession(sql, id)!).key));
    expect(await revisions()).toEqual([{ rev: 1, text: "First try" }]);
    expect(await publish({ doc: "" })).toMatchObject({ status: 201, body: { id, doc: { rev: 0 } } });
    expect(await revisions()).toEqual([]);
  });

  it("is its owner's alone: no other member, no agent, and not of a bot that is published or ended", async () => {
    const { BOT, PRIVATE, call, agent, person, publish, made, store } = await private_();
    expect(error(await publish({}, undefined, BEN))).toEqual([404, "not_found", undefined]);
    // The bot's own agent acts for its owner, and reads all of this bot.
    expect(error(await publish({}, undefined, agent(PRIVATE)))).toEqual([403, "forbidden", "owner_only"]);
    expect(error(await publish({}, undefined, agent(BOT)))).toEqual([404, "not_found", undefined]);
    // A key with no maker on record owns the bots such keys make, and publishes none.
    const nobodys = (await call(person(NOBODY), "POST", "/bots", { name: "Nobody's" })).body.id as string;
    expect(error(await call(person(NOBODY), "POST", `/bots/${nobodys}/publish`, { doc: DOC, docRev: 0, audience: PEOPLE, grants: [] }))).toEqual([403, "forbidden", "owner_only"]);
    expect(await store((sql) => sql.exec("SELECT 1 FROM session WHERE published_from = ?", nobodys))).toEqual([]);
    const body = { doc: DOC, docRev: 0, audience: "org", grants: [] };
    expect(error(await call(ANA, "POST", `/bots/${BOT}/publish`, body))).toEqual([409, "refused", "published"]);
    await store((sql) => void sql.exec("UPDATE session SET done_at = 1 WHERE id = ?", PRIVATE));
    expect(error(await publish())).toEqual([409, "refused", "bot_ended"]);
    expect(await made()).toEqual([]);
  });

  it("makes nothing of a request that cannot be: an earlier Doc, a wrong field, a connection for everyone from no admin", async () => {
    const { connection, publish, made, admins } = await private_();
    expect(error(await publish({ docRev: 0 }))).toEqual([409, "conflict", "rev_moved"]);
    const repository = { kind: "repository", id: "77", rights: "read" };
    for (const [field, value] of [["doc", 1], ["docRev", "1"], ["audience", "everyone"], ["audience", undefined], ["name", " "], ["grants", undefined], ["grants", [{ ...repository, rights: "write" }]], ["grants", [{ ...repository, extra: 1 }]], ["grants", [repository, repository]]] as const)
      expect(error(await publish({ [field]: value })), field).toEqual([400, "invalid_request", field]);
    const grants = [{ kind: "connection", id: await connection(ANA, "Linear"), rights: "use" }];
    const everyone = await publish({ audience: "org", grants });
    expect(error(everyone)).toEqual([403, "forbidden", "owner_cannot_give"]);
    expect(everyone.body.error.grant).toEqual({ kind: "connection", id: grants[0]!.id });
    expect(await made()).toEqual([]);
    await admins([ANA]);
    expect((await publish({ audience: "org", grants })).body.audience).toBe("org");
  });

  it("asks again, before it opens, what may have changed while the entries were written", async () => {
    const { PRIVATE, publish, leave, connection, store, admins, person, made } = await private_();
    await admins([ANA]);
    const linear = await connection(ANA, "Linear");
    const id = await leave({ audience: "org" });
    const w = { op: "publish", bot: PRIVATE, doc: DOC, docRev: 0, audience: "org", grants: [{ kind: "connection", id: linear, rights: "use" }] } as unknown as Publish;
    const opens = () => store((sql) => transact(sql, Date.now(), (tx) => openPublished(tx, person(ANA), w, id, undefined, "h")));
    await admins([]);
    expect(await opens()).toMatchObject({ ok: false, reason: "owner_cannot_give" });
    await admins([ANA]);
    await store((sql) => void sql.exec("UPDATE session SET done_at = 1 WHERE id = ?", id));
    expect(await opens()).toMatchObject({ ok: false, reason: "bot_ended" });
    expect((await made())[0]!.opened_at).toBeNull();
    // One that was ended is not finished: the next is another bot.
    expect((await publish()).body.id).not.toBe(id);
  });

  it("does not open without an entry that is not there any more", async () => {
    const { publish, made, meanwhile } = await private_();
    await meanwhile(async () => ({ grants: [], changes: [] }));
    const r = await publish();
    expect(r.body.error.grant).toEqual({ kind: "repository", id: "77" });
    expect((await made())[0]!.opened_at).toBeNull();
    expect(await publish()).toMatchObject({ status: 201, body: { id: r.body.error.bot } });
  });

  it("opens nothing of a private bot that was deleted or ended while the entries were written, and leaves none", async () => {
    for (const [name, code] of [["thread.delete", "not_found"], ["thread.done", "refused"]] as const) {
      const { PRIVATE, publish, made, meanwhile, person, store } = await private_();
      await meanwhile(async (org) => void expect(await org.mutate(person(ANA), { name, args: { sid: PRIVATE }, idem: "gone" })).not.toHaveProperty("error"));
      const r = await publish({ grants: [{ kind: "repository", id: "77", rights: "read" }] });
      expect(r.body.error.code, name).toBe(code);
      expect(r.body.error.bot).toBeUndefined();
      expect(await made()).toEqual([]);
      expect(await store((sql) => sql.exec("SELECT 1 FROM bot_event WHERE type = 'bot.published'"))).toEqual([]);
    }
  });

  it("can be deleted by its owner until it opens, with what it was given, and only ended after", async () => {
    const { BOT, call, connection, leave, publish, made, person } = await private_();
    const linear = { kind: "connection", id: await connection(ANA, "Linear"), rights: "use" };
    const id = await leave({ grants: [linear] });
    const given = await call(ANA, "PUT", `/bots/${id}/grants/connection/${linear.id}`, { rev: 0 });
    expect(given.body.grants).toHaveLength(1);
    expect((await call(BEN, "DELETE", `/bots/${id}`)).status).toBe(404);
    // Under a key that was another request's, nothing is taken from it.
    expect((await call(ANA, "POST", "/bots", { name: "Other" }, "d-0")).status).toBe(201);
    expect(error(await call(ANA, "DELETE", `/bots/${id}`, undefined, "d-0"))).toEqual([409, "idempotency_conflict", undefined]);
    expect((await call(ANA, "GET", `/bots/${id}/grants`)).body).toEqual(given.body);
    expect((await call(ANA, "DELETE", `/bots/${id}`, undefined, "d-1")).status).toBe(204);
    expect((await call(ANA, "DELETE", `/bots/${id}`, undefined, "d-1")).status).toBe(204);
    expect((await call(ANA, "GET", `/bots/${id}`)).status).toBe(404);
    expect(await made()).toEqual([]);
    expect(await (bindings.COMPUTERS.getByName(person(ANA).org) as unknown as ComputerRpc).botGrants(id)).toEqual([]);
    const open = (await publish()).body.id as string;
    const has = (await call(ANA, "GET", `/bots/${open}/grants`)).body;
    expect(has.grants).not.toEqual([]);
    for (const bot of [open, BOT]) expect(error(await call(ANA, "DELETE", `/bots/${bot}`))).toEqual([409, "refused", "published"]);
    expect((await call(ANA, "GET", `/bots/${open}/grants`)).body).toEqual(has);
    // Ended as any session is, and for good.
    expect((await call(ANA, "PATCH", `/sessions/${open}`, { archived: true })).status).toBe(200);
    expect((await call(ANA, "GET", `/bots/${open}`)).body.endedAt).not.toBeNull();
    expect(error(await call(ANA, "POST", "/bots", { from: open }))).toEqual([409, "refused", "bot_ended"]);
  });

  it("is found after a new name by what it was made from, and by the name it has", async () => {
    const { call, publish, made } = await private_();
    const id = (await publish({ name: "Sales" })).body.id as string;
    expect((await call(ANA, "PATCH", `/bots/${id}`, { name: "Support" })).status).toBe(200);
    for (const name of ["Sales", "Support"]) expect(await publish({ name }), name).toMatchObject({ status: 200, body: { id, name: "Support" } });
    expect(error(await publish({ name: "Support", doc: "Other" }))).toEqual([409, "refused", "already_published"]);
    // The name it had is free for another.
    const other = await publish({ name: "Sales", doc: "Other" });
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(id);
    expect(await made()).toHaveLength(2);
  });

  it("is known to its owner alone until it opens: not to an admin, nor by another answer to a key with no maker", async () => {
    const { publish, call, person, leave } = await private_();
    const closed = await leave({ audience: "org" });
    const admin = { ...person(BEN), admin: true };
    const none = "cs_00000000000000ff";
    const asks = [
      [admin, "GET", "slack"], [admin, "DELETE", "slack"],
      [person(NOBODY), "POST", "conversations/me/messages", { text: "Hi" }], [person(NOBODY), "GET", "card"],
    ] as const;
    const answer = async ([who, method, path, body]: (typeof asks)[number], bot: string) => {
      const r = await call(who, method, `/bots/${bot}/${path}`, body);
      return [r.status, r.body.error.code, r.body.error.reason, r.body.error.message];
    };
    for (const ask of asks) expect(await answer(ask, closed), `${ask[1]} ${ask[2]}`).toEqual(await answer(ask, none));
    expect((await publish({ audience: "org" })).body.id).toBe(closed);
    expect((await call(person(NOBODY), "POST", `/bots/${closed}/conversations/me/messages`, { text: "Hi" })).body.error.reason).toBe("key_without_person");
    expect((await call(admin, "GET", `/bots/${closed}/slack`)).status).toBe(200);
  });

  it("never has two bots of one name: a publish without one finishes, or finds, what was published by that name", async () => {
    const { PRIVATE, call, publish, leave, made } = await private_();
    const named = async (name: string) => expect((await call(ANA, "PATCH", `/bots/${PRIVATE}`, { name })).status).toBe(200);
    await named("A");
    const id = await leave({ name: "A" });
    expect(await publish()).toMatchObject({ status: 201, body: { id, name: "A" } });
    expect(await publish({ name: "A" })).toMatchObject({ status: 200, body: { id } });
    expect(error(await publish({ doc: "Other" }))).toEqual([409, "refused", "already_published"]);
    expect(await made()).toHaveLength(1);
  });

  it("a bot that is finished has the name of the publish that finished it", async () => {
    const { PRIVATE, call, publish, leave } = await private_();
    await call(ANA, "PATCH", `/bots/${PRIVATE}`, { name: "Old" });
    const id = await leave();
    await call(ANA, "PATCH", `/bots/${PRIVATE}`, { name: "New" });
    expect(await publish()).toMatchObject({ status: 201, body: { id, name: "New" } });
  });

  it("gives an owner who is no admin any more the bot they published when they were", async () => {
    const { publish, connection, admins } = await private_();
    await admins([ANA]);
    const asked = { audience: "org", grants: [{ kind: "connection", id: await connection(ANA, "Linear"), rights: "use" }] };
    const { id } = (await publish(asked)).body;
    await admins([]);
    expect(await publish(asked)).toMatchObject({ status: 200, body: { id } });
  });
});
