import { describe, expect, it, vi } from "vitest";
import { nextCheckIn } from "../src/actors/org/check-in.js";
import { readSession } from "../src/actors/org/records.js";
import { ANA, BEN, CAT, error, PEOPLE, world } from "./bot-world.js";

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
  return { ...w, rev, publish, made, told };
}

describe("publishing a bot", () => {
  it("makes a second one with what was sent and nothing else, that those named can talk to", async () => {
    const { PRIVATE, call, connection, publish, told } = await private_();
    const linear = await connection(ANA, "Linear");
    const r = await publish({ name: "Releases", grants: [{ kind: "repository", id: "77", rights: "read" }, { kind: "connection", id: linear, rights: "use", tools: [{ name: "read", digest: "d_read" }] }] });
    expect(r).toMatchObject({ status: 201, body: { name: "Releases", state: "published", audience: PEOPLE, publishedFrom: PRIVATE } });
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

  it("stays closed when an entry is refused, naming it, and the next publish finishes that bot as it asks", async () => {
    const { PRIVATE, call, connection, publish, made, told, store } = await private_();
    const [asana, linear] = [await connection(ANA, "Asana", null), await connection(ANA, "Linear")];
    const repository = { kind: "repository", id: "77", rights: "read" };
    const refused = await publish({ audience: { people: [CAT] }, doc: "First try", grants: [repository, { kind: "connection", id: asana, rights: "use" }] }, "p-1");
    expect(error(refused)).toEqual([409, "refused", "no_approved_tools"]);
    expect(refused.body.error.grant).toEqual({ kind: "connection", id: asana });
    const [left] = await made();
    expect(left!.opened_at).toBeNull();
    // Nobody reaches it, nothing wakes it, and nothing says that it is published.
    for (const who of [ANA, CAT]) expect([404, 409]).toContain((await call(who, "POST", `/bots/${left!.id}/conversations/me/messages`, { text: "Hi" })).status);
    expect((await call(CAT, "GET", `/bots/${left!.id}/card`)).status).toBe(404);
    expect(await store((sql) => nextCheckIn(sql, readSession(sql, left!.id)!))).toBeNull();
    expect((await call(ANA, "GET", `/bots/${PRIVATE}`)).body.publishedAs).toBeNull();
    expect(await told()).toEqual([]);

    const done = await publish({ grants: [{ kind: "connection", id: linear, rights: "use" }] }, "p-2");
    expect(done).toMatchObject({ status: 201, body: { id: left!.id, audience: PEOPLE } });
    expect((await call(ANA, "GET", `/bots/${left!.id}/grants`)).body.grants.map((g: any) => g.id)).toEqual([linear]);
    expect((await call(ANA, "GET", `/bots/${left!.id}/doc`)).body).toMatchObject({ text: DOC, rev: 1 });
    // What the first try had written is nowhere.
    expect(await store((sql) => sql.exec("SELECT * FROM doc_rev WHERE track_id = ?", left!.id).length)).toBe(1);
    expect((await call(CAT, "GET", `/bots/${left!.id}/card`)).status).toBe(404);
    expect(await told()).toHaveLength(1);
  });

  it("is its owner's alone: no other member, no agent, and not of a bot that is published or ended", async () => {
    const { BOT, PRIVATE, call, agent, person, publish, made, store } = await private_();
    expect((await publish({}, undefined, BEN)).status).toBe(404);
    for (const id of [PRIVATE, BOT]) expect([403, 404]).toContain((await publish({}, undefined, agent(id))).status);
    expect([403, 404]).toContain((await publish({}, undefined, { ...person(ANA), subject: "user:nobody" })).status);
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
});
