import { describe, expect, it, vi } from "vitest";
import type { BotAudience } from "../src/api-objects/bot.js";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { conversationId } from "../src/actors/org/conversations.js";
import type { NeedRec } from "../src/actors/org/needs.js";
import type { Sql } from "../src/durable/sql.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { routeComputerApi } from "../src/http/api/dispatch.js";
import { member, noGrants, withActor, type Fakes } from "./org.test.js";
import { open, publish, setAudience } from "./published-bot.js";

/**
 * A published bot asking its owner for what it lacks (design 031 5). Permissions: a yes here gives everyone who can talk
 * to the bot answers drawn from the owner's account, so who can give one, to what, and for whom is what is checked. From
 * the request to the rows, with the owner's connections and the store of what a bot can use faked.
 */

const [ANA, BEN, CAT] = ["usr_a", "usr_b", "usr_c"];
const LINEAR = { id: "conn_1", label: "linear", displayName: "Ana" };
const TWO: BotAudience = { people: [ANA!, BEN!, CAT!] };
let worlds = 0;

type World = {
  org: OrgDurableObject;
  sql: Sql;
  BOT: string;
  ben: string;
  cat: string;
  /** `request_connection` by the session's own agent. */
  ask(sid: string, body?: object, as?: string): Promise<{ status: number; body: any }>;
  answer(as: Principal, needId: string, a: object): Promise<any>;
  mutate(as: Principal, name: string, args: object): Promise<any>;
  need(id: string): NeedRec;
  /** What each session was told since the last look. */
  told(): Promise<[string, string][]>;
  gave: object[];
  store: { answer: boolean };
};

/** A published bot of Ana's with a conversation of Ben's and one of Cat's. */
async function world(audience: BotAudience, fn: (w: World) => Promise<void>, found: unknown = LINEAR) {
  const n = ++worlds;
  const name = `asks${n}`;
  const BOT = `cs_00000000000${n.toString(16)}0a01`;
  const gave: object[] = [];
  const store = { answer: true };
  const putBotGrant = async (g: object) => (gave.push(g), store.answer ? { grants: [], changes: [] } : { refused: "not_connected" as const });
  const fakes: Fakes = { calls: [], canUse: { ...noGrants, putBotGrant } };
  await withActor(name, async (org, _f, sql) => {
    await org.listBots(member(ANA!, name), {});
    publish(sql, BOT, name, null, audience);
    open(sql, BOT);
    const agent = (sid: string): Principal => ({ ...member(ANA!, name), subject: sid, kind: "agent", via: "agent", audiences: [], session: sid });
    const objects = (o: unknown) => ({ getByName: () => o, idFromName: () => "id", get: () => o });
    const env = { ORGS: objects(org), SESSION_LOG: objects({ accept: async (_p: unknown, e: { id: string }) => ({ ok: true, id: e.id, duplicate: false, outcome: { state: "waiting" } }) }), COMPUTERS: objects({ connectionToAsk: async () => found, repositoryToAsk: async (_bot: string, name: string) => (name === "acme/billing" ? { id: "77", label: "acme/billing" } : name === "acme/web" ? "given" : "none") }) };
    const call = async (p: Principal, path: string, body: object) => {
      const url = new URL(`https://blue.test/v1/computer${path}`);
      const identity = { kind: "user", userId: "user_1", accountId: name, organizationId: name, ocPrincipal: p } as unknown as RequestIdentity;
      const request = new Request(url, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": `k${Math.random()}` }, body: JSON.stringify(body) });
      const res = await routeComputerApi(request, env as never, identity, name, { computerApi: vi.fn() } as never, url.pathname.slice("/v1/computer".length));
      return { status: res.status, body: (await res.json()) as any };
    };
    for (const who of [BEN!, CAT!]) expect((await call(member(who, name), `/bots/${BOT}/conversations/me/messages`, { text: "Is the fix in?" })).status).toBeLessThan(300);
    await org.drain();
    const mutate = async (p: Principal, m: string, args: object) => {
      const r = (await org.mutate(p, { name: m, args, idem: `m${Math.random()}` })) as { error?: unknown };
      return r.error ?? r;
    };
    fakes.calls.length = 0;
    await fn({
      org, sql, BOT, gave, store, mutate,
      ben: conversationId(BOT, `user:${BEN}`),
      cat: conversationId(BOT, `user:${CAT}`),
      ask: (sid, body = {}, as = sid) => call(agent(as), `/work/threads/${sid}/asks`, { kind: "connection", id: "linear", reason: "to see the ticket", ...body }),
      answer: (p, needId, a) => mutate(p, "need.answer", { needId, ...a }),
      need: (id) => sql.exec<NeedRec>("SELECT * FROM need WHERE id = ?", id)[0]!,
      told: async () => {
        await org.drain();
        const sent = fakes.calls.filter((c) => c[0] === "SessionLog.accept").map((c) => [c[2], (c[1] as any).body.input] as [unknown, string]);
        fakes.calls.length = 0;
        return sent as unknown as [string, string][];
      },
    });
  }, fakes);
}

const ana = (over: Partial<Principal> = {}): Principal => ({ ...member(ANA!, `asks${worlds}`), ...over });
const why = (r: { status: number; body: any }) => [r.status, r.body?.error?.reason ?? r.body?.error?.code];
const texts = async (w: World) => (await w.told()).map(([, t]) => t);

describe("a published bot asks its owner", () => {
  it("one need on the bot, with the whole entry; a second session that lacks the same joins it, and a yes gives exactly that", async () => {
    await world(TWO, async (w) => {
      const first = await w.ask(w.ben);
      expect(first).toMatchObject({ status: 200, body: { value: { label: "Linear as Ana" } } });
      const id = first.body.value.needId as string;
      expect((await w.ask(w.cat, { reason: "another reason" })).body.value.needId).toBe(id);
      const need = w.need(id);
      expect([need.session_id, need.audience, need.state]).toEqual([w.BOT, `member:${ANA}`, "open"]);
      expect(JSON.parse(need.proposal!)).toMatchObject({ kind: "connection", id: "conn_1", label: "Linear as Ana", rights: "use", audience: TWO, asked: { sessionId: w.ben, reason: "to see the ticket" } });

      expect(await w.answer(ana(), id, { option: 0 })).not.toHaveProperty("code");
      expect(await texts(w)).toEqual([expect.stringContaining("can now use Linear as Ana"), expect.stringContaining("can now use Linear as Ana")]);
      expect(w.gave).toEqual([{ bot: w.BOT, owner: ANA, kind: "connection", id: "conn_1" }]);
      expect(await w.answer(ana(), id, { option: 0 })).toMatchObject({ reason: "not_open" });
    });
  });

  it("is answered by its owner alone, signed in, by a choice; nothing else closes it", async () => {
    await world(TWO, async (w) => {
      const id = (await w.ask(w.ben)).body.value.needId as string;
      const others: Principal[] = [ana({ kind: "key", via: "api" }), ana({ kind: "agent", via: "agent", subject: w.BOT, session: w.BOT, audiences: [] }), { ...ana(), subject: BEN!, audiences: ["org", `member:${BEN}`] }];
      for (const p of others) expect(await w.answer(p, id, { option: 0 })).toHaveProperty("code");
      expect(await w.answer(ana(), id, { text: "Yes, go ahead" })).toMatchObject({ reason: "press_a_choice" });
      expect(await w.answer(ana(), id, { option: 0, text: "Only today" })).toMatchObject({ reason: "press_a_choice" });
      expect(await w.mutate(others[1]!, "need.withdraw", { needId: id })).toHaveProperty("code");
      await w.mutate(others[1]!, "thread.attention", { sid: w.BOT, what: null });
      await w.mutate(ana(), "thread.attention", { sid: w.BOT, what: null });
      expect(w.need(id).state).toBe("open");
      expect(w.gave).toEqual([]);
    });
  });

  it("a yes after the audience changed gives nothing, and those who asked may ask again for the new one", async () => {
    await world(TWO, async (w) => {
      const id = (await w.ask(w.ben)).body.value.needId as string;
      setAudience(w.sql, w.BOT, { people: [ANA!, BEN!, CAT!, "usr_d"] });
      expect(await w.answer(ana(), id, { option: 0 })).toMatchObject({ reason: "stale" });
      expect(w.need(id).state).toBe("void");
      expect(await texts(w)).toEqual([expect.stringContaining("nothing was added")]);
      expect(w.gave).toEqual([]);
      const again = (await w.ask(w.ben)).body.value.needId as string;
      expect(again).not.toBe(id);
      expect(JSON.parse(w.need(again).proposal!).audience.people).toContain("usr_d");
      // Asked anew after another change, without the owner having looked: the old one is over, and there is one open.
      setAudience(w.sql, w.BOT, TWO);
      await w.ask(w.cat);
      expect(w.sql.exec("SELECT id FROM need WHERE session_id = ? AND state = 'open'", w.BOT)).toHaveLength(1);
      expect(w.need(again).state).toBe("void");
    });
  });

  it("told no, by either way of saying it, a session does not ask again; another one may", async () => {
    await world(TWO, async (w) => {
      const id = (await w.ask(w.ben)).body.value.needId as string;
      await w.answer(ana(), id, { option: 1 });
      expect(await texts(w)).toEqual([expect.stringContaining("said no to Linear as Ana")]);
      expect(why(await w.ask(w.ben))).toEqual([409, "declined"]);
      const next = await w.ask(w.cat);
      expect(next.status).toBe(200);
      // Taken off the owner's list is a no as well.
      expect(await w.mutate(ana(), "page.dismiss", { sid: w.BOT, needId: next.body.value.needId })).not.toHaveProperty("code");
      expect(why(await w.ask(w.cat))).toEqual([409, "declined"]);
      expect(w.gave).toEqual([]);
    });
  });

  it("says so when the connection is gone by the time of the yes", async () => {
    await world(TWO, async (w) => {
      const id = (await w.ask(w.ben)).body.value.needId as string;
      w.store.answer = false;
      await w.answer(ana(), id, { option: 0 });
      expect(await texts(w)).toEqual([expect.stringContaining("could not be given")]);
      expect(w.sql.exec<{ what: string }>("SELECT what FROM note WHERE session_id = ?", w.BOT).map((r) => r.what)).toEqual([expect.stringContaining("was not given Linear as Ana")]);
    });
  });

  it("is for a session beneath a published bot, by its own agent; a secret is refused, and an ordinary thread asks its person", async () => {
    await world(TWO, async (w) => {
      expect(why(await w.ask(w.ben, { kind: "secret", id: "API_KEY" }))).toEqual([409, "no_secrets"]);
      expect((await w.ask(w.ben, {}, w.cat)).status).toBe(404);
      const mine = "cs_00000000000fff01";
      await w.org.createSession(ana(), { id: mine });
      expect(why(await w.ask(mine))).toEqual([409, "not_published"]);
      expect(w.sql.exec("SELECT id FROM need")).toHaveLength(0);
    });
    await world(TWO, async (w) => expect(why(await w.ask(w.ben))).toEqual([409, "owner_has_none"]), "none");
    await world(TWO, async (w) => expect(why(await w.ask(w.ben))).toEqual([409, "already_given"]), "given");
  });

  it("asks for a repository the organization's GitHub App reaches, by name, to read; a yes gives that one", async () => {
    await world(TWO, async (w) => {
      const asked = await w.ask(w.ben, { kind: "repository", id: "acme/billing" });
      expect(asked).toMatchObject({ status: 200, body: { value: { label: "acme/billing" } } });
      const id = asked.body.value.needId as string;
      expect(JSON.parse(w.need(id).proposal!)).toMatchObject({ kind: "repository", id: "77", rights: "read" });
      expect(why(await w.ask(w.ben, { kind: "repository", id: "acme/web" }))).toEqual([409, "already_given"]);
      expect(why(await w.ask(w.ben, { kind: "repository", id: "other/secret" }))).toEqual([409, "not_reached"]);
      expect((await w.ask(w.ben, { kind: "repository", id: "acme" })).status).toBe(400);
      await w.answer(ana(), id, { option: 0 });
      expect(w.gave).toEqual([{ bot: w.BOT, owner: ANA, kind: "repository", id: "77" }]);
    });
  });

  it("for a bot everyone talks to needs an owner who is an admin, when asked and when answered", async () => {
    await world("org", async (w) => {
      expect(why(await w.ask(w.ben))).toEqual([409, "owner_cannot_give"]);
      expect(w.sql.exec("SELECT id FROM need")).toHaveLength(0);
    });
  });
});
