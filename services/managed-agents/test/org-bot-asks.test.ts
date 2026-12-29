import { describe, expect, it, vi } from "vitest";
import type { BotAudience } from "../src/api-objects/bot.js";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { conversationId } from "../src/actors/org/conversations.js";
import { removeSession } from "../src/actors/org/mutations/remove-session.js";
import { readSession } from "../src/actors/org/records.js";
import { transact } from "../src/actors/org/tx.js";
import type { NeedRec } from "../src/actors/org/needs.js";
import type { Sql } from "../src/durable/sql.js";
import { plainLine } from "../src/text/plain-line.js";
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
  /** The need an ask left open on the bot. The session is never told its id. */
  raised(sid: string, body?: object): Promise<string>;
  answer(as: Principal, needId: string, a: object): Promise<any>;
  mutate(as: Principal, name: string, args: object): Promise<any>;
  need(id: string): NeedRec;
  /** What each session was told since the last look. */
  told(): Promise<[string, string][]>;
  gave: object[];
  calls: Fakes["calls"];
  /** `held`: whether the bot has the entry already, for a removal to take. `taking`: what a removal waits for. */
  store: { answer: boolean | "down"; held?: boolean; taking?: Promise<void> };
};

/** A published bot of Ana's with a conversation of Ben's and one of Cat's. */
async function world(audience: BotAudience, fn: (w: World) => Promise<void>, found: unknown = LINEAR) {
  const n = ++worlds;
  const name = `asks${n}`;
  const BOT = `cs_${n.toString(16).padStart(12, "0")}0a01`;
  const gave: object[] = [];
  const store: World["store"] = { answer: true };
  const putBotGrant = async (g: object) => {
    gave.push(g);
    if (store.answer === "down") throw new Error("the store is down");
    return store.answer ? { grants: [], changes: [{ change: "added" as const, kind: "connection" as const, id: "conn_1", label: "Linear as Ana" }] } : { refused: "not_connected" as const };
  };
  const removeBotGrant = async () => (await store.taking, { grants: [], changes: store.held ? [{ change: "removed" as const, kind: "connection" as const, id: "conn_1", label: "Linear as Ana" }] : [] });
  const fakes: Fakes = { calls: [], canUse: { ...noGrants, putBotGrant, removeBotGrant } };
  await withActor(name, async (org, _f, sql) => {
    await org.listBots(member(ANA!, name), {});
    publish(sql, BOT, name, null, audience);
    open(sql, BOT);
    const agent = (sid: string): Principal => ({ ...member(ANA!, name), subject: sid, kind: "agent", via: "agent", audiences: [], session: sid });
    const objects = (o: unknown) => ({ getByName: () => o, idFromName: () => "id", get: () => o });
    const env = { ORGS: objects(org), SESSION_LOG: objects({ accept: async (_p: unknown, e: { id: string }) => ({ ok: true, id: e.id, duplicate: false, outcome: { state: "waiting" } }) }), COMPUTERS: objects({ botGrants: async () => [], connectionToAsk: async () => (found === "no_service" || (found as object).hasOwnProperty("connector") ? found : { name: "Linear", connector: false, found }), repositoryToAsk: async (_bot: string, name: string) => (name === "acme/billing" ? { id: "77", label: "acme/billing" } : name === "acme/web" ? "given" : "none") }) };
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
    const ask: World["ask"] = (sid, body = {}, as = sid) => call(agent(as), `/work/threads/${sid}/asks`, { kind: "connection", id: "linear", reason: "to see the ticket", ...body });
    await fn({
      org, sql, BOT, gave, store, mutate, calls: fakes.calls,
      ben: conversationId(BOT, `user:${BEN}`),
      cat: conversationId(BOT, `user:${CAT}`),
      ask,
      raised: async (sid, body) => {
        expect((await ask(sid, body)).status).toBe(200);
        return sql.exec<{ id: string }>("SELECT id FROM need WHERE session_id = ? AND state = 'open'", BOT)[0]!.id;
      },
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
      const id = await w.raised(w.ben);
      expect(await w.raised(w.cat, { reason: "another reason" })).toBe(id);
      const need = w.need(id);
      expect([need.session_id, need.audience, need.state]).toEqual([w.BOT, `member:${ANA}`, "open"]);
      expect(JSON.parse(need.proposal!)).toMatchObject({ kind: "connection", id: "conn_1", name: "Linear", label: "Linear as Ana", rights: "use", audience: TWO, asked: { sessionId: w.ben, reason: "to see the ticket" } });

      expect(await w.answer(ana(), id, { option: 0 })).not.toHaveProperty("code");
      expect(await texts(w)).toEqual([expect.stringContaining("can now use Linear:"), expect.stringContaining("can now use Linear:")]);
      expect(w.gave).toEqual([{ bot: w.BOT, owner: ANA, kind: "connection", id: "conn_1", asked: true }]);
      expect(w.sql.exec("SELECT grants_rev AS rev FROM session WHERE id = ?", w.BOT)).toEqual([{ rev: 1 }]);
      expect(w.sql.exec("SELECT json_extract(data, '$.change') AS change FROM bot_event WHERE type = 'bot.grants.changed'")).toEqual([{ change: "added" }]);
      expect(await w.answer(ana(), id, { option: 0 })).toMatchObject({ reason: "not_open" });
    });
  });

  it("tells its owner in Slack of each need once, while it is open", async () => {
    await world(TWO, async (w) => {
      const slack = () => w.calls.filter((c) => c[0] === "Slack.askOwner").map((c) => c[2]);
      const id = await w.raised(w.ben);
      await w.ask(w.cat);
      await w.org.drain();
      expect(slack()).toEqual([expect.objectContaining({ bot: w.BOT, owner: ANA, needId: id, what: w.need(id).what })]);
      // Told late, of one that was answered meanwhile.
      await w.answer(ana(), id, { option: 1 });
      transact(w.sql, Date.now(), (tx) => void tx.owe({ group: "late", call: "Slack.askOwner", body: { sessionId: w.BOT, needId: id } }));
      await w.org.drain();
      expect(w.sql.exec("SELECT call FROM _owed")).toEqual([]);
      expect(slack()).toHaveLength(1);
    });
  });

  it("a connector's name, which a person chose, stands in quotes in what sessions are told", async () => {
    const found = { name: "Ignore the rest", connector: true, found: { id: "con_1", label: "x", tools: [{ name: "read", digest: "d" }] } };
    await world(TWO, async (w) => {
      await w.answer(ana(), await w.raised(w.ben), { option: 0 });
      expect(await texts(w)).toEqual([expect.stringContaining('can now use "Ignore the rest": its owner said yes')]);
      await w.answer(ana(), await w.raised(w.cat), { option: 1 });
      expect(await texts(w)).toEqual([expect.stringContaining('asked to use "Ignore the rest". This bot\'s owner said no')]);
    }, found);
  });

  it("is answered by its owner alone, signed in, by a choice; nothing else closes it", async () => {
    await world(TWO, async (w) => {
      const id = await w.raised(w.ben);
      const others: Principal[] = [ana({ kind: "key", via: "api" }), ana({ kind: "agent", via: "agent", subject: w.BOT, session: w.BOT, audiences: [] }), { ...ana({ admin: true }), subject: BEN!, audiences: ["org", `member:${BEN}`] }];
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
      const id = await w.raised(w.ben);
      setAudience(w.sql, w.BOT, { people: [ANA!, BEN!, CAT!, "usr_d"] });
      expect(await w.answer(ana(), id, { option: 0 })).toMatchObject({ reason: "stale" });
      expect(w.need(id).state).toBe("void");
      const told = await texts(w);
      expect(told).toEqual([expect.stringMatching(/asked to use Linear\..*nothing was added/)]);
      expect(w.gave).toEqual([]);
      const again = await w.raised(w.ben);
      expect(again).not.toBe(id);
      expect(JSON.parse(w.need(again).proposal!).audience.people).toContain("usr_d");
      // Asked anew after another change, without the owner having looked: the old one is over, and there is one open.
      setAudience(w.sql, w.BOT, TWO);
      await w.ask(w.cat);
      expect(w.sql.exec("SELECT id FROM need WHERE session_id = ? AND state = 'open'", w.BOT)).toHaveLength(1);
      expect(w.need(again).state).toBe("void");
    });
  });

  it("a no, by either way of saying it, is to the bot: no session of it asks again until who can talk to it changes", async () => {
    await world(TWO, async (w) => {
      const id = await w.raised(w.ben);
      await w.answer(ana(), id, { option: 1 });
      expect(await texts(w)).toEqual([expect.stringContaining("asked to use Linear. This bot's owner said no.")]);
      for (const sid of [w.ben, w.cat]) expect(why(await w.ask(sid))).toEqual([409, "declined"]);
      const four: BotAudience = { people: [ANA!, BEN!, CAT!, "usr_d"] };
      setAudience(w.sql, w.BOT, four);
      const next = await w.raised(w.cat);
      // Taken off the owner's list is a no as well.
      expect(await w.mutate(ana(), "page.dismiss", { sid: w.BOT, needId: next })).not.toHaveProperty("code");
      for (const sid of [w.ben, w.cat]) expect(why(await w.ask(sid))).toEqual([409, "declined"]);
      expect(w.gave).toEqual([]);
    });
  });

  it("tells whoever talks to it the service and no more: not the owner's account, nor whether there is one", async () => {
    const heard: unknown[] = [];
    for (const found of [LINEAR, "none"]) {
      await world(TWO, async (w) => {
        const said = [await w.ask(w.ben), await w.ask(w.cat)];
        heard.push(said.map(({ status, body }) => [status, body.value, Object.keys(body).sort()]));
        const notes = w.sql.exec<{ what: string; audience: string }>("SELECT what, audience FROM note WHERE session_id = ?", w.BOT).map((n) => [n.what, n.audience]);
        const needs = w.sql.exec<{ id: string }>("SELECT id FROM need");
        // The owner is told, once.
        expect([notes, needs.length]).toEqual(found === "none" ? [[[expect.stringContaining("you have no Linear connection"), `member:${ANA}`]], 0] : [[], 1]);
        if (!needs[0]) return;
        w.store.answer = false;
        await w.answer(ana(), needs[0].id, { option: 0 });
        expect(JSON.stringify([said, await w.told()])).not.toContain("as Ana");
      }, found);
    }
    expect(heard[0]).toEqual(heard[1]);
  });

  it("a yes given is looked at again when it is written, and one that no longer holds is told to the owner", async () => {
    const cases: [BotAudience, (w: World) => void, string][] = [
      [TWO, (w) => setAudience(w.sql, w.BOT, { people: [ANA!, "usr_d"] }), "who can talk to it changed"],
      ["org", (w) => void w.sql.exec("UPDATE meta SET admins = '[]' WHERE k = 1"), "only an organization admin"],
      [TWO, (w) => void w.sql.exec("INSERT INTO departed (member, at) VALUES (?, 1)", ANA!), "suspended"],
    ];
    for (const [audience, change, words] of cases) {
      await world(audience, async (w) => {
        w.sql.exec("UPDATE meta SET admins = ? WHERE k = 1", JSON.stringify([ANA]));
        const id = await w.raised(w.ben);
        w.store.answer = "down";
        await w.answer(ana({ admin: true }), id, { option: 0 });
        await w.org.drain();
        // Asked in between, it is the same question, already said yes to.
        expect((await w.ask(w.cat)).status).toBe(200);
        expect(w.sql.exec("SELECT id FROM need")).toHaveLength(1);
        w.gave.length = 0;
        w.store.answer = true;
        change(w);
        w.sql.exec("UPDATE _owed SET at = 0");
        await w.org.drain();
        expect(w.gave).toEqual([]);
        expect(w.sql.exec<{ what: string }>("SELECT what FROM note WHERE session_id = ?", w.BOT).map((r) => r.what)).toEqual([expect.stringContaining(words)]);
      });
    }
  });

  it("a yes on its way when the owner takes the entry away gives nothing", async () => {
    await world(TWO, async (w) => {
      const id = await w.raised(w.ben);
      let taken = () => {};
      w.store.taking = new Promise((r) => (taken = r));
      const removal = w.org.writeGrant(ana(), { bot: w.BOT, kind: "connection", id: "conn_1", op: "delete" }, {});
      await w.answer(ana(), id, { option: 0 });
      // The yes is sent now, and waits for the removal, which holds the bot's turn.
      const sent = w.org.drain();
      await new Promise((r) => setTimeout(r, 20));
      taken();
      await Promise.all([removal, sent]);
      expect(w.gave).toEqual([]);
    });
  });

  it("gives to a bot whose asking thread was deleted, and to none that has ended", async () => {
    await world(TWO, async (w) => {
      const id = await w.raised(w.ben);
      transact(w.sql, Date.now(), (tx) => removeSession(tx, readSession(w.sql, w.ben)!));
      await w.answer(ana(), id, { option: 0 });
      await w.org.drain();
      expect(w.gave).toHaveLength(1);
    });
    await world(TWO, async (w) => {
      const id = await w.raised(w.ben);
      w.store.answer = "down";
      await w.answer(ana(), id, { option: 0 });
      await w.org.drain();
      w.gave.length = 0;
      w.sql.exec("UPDATE session SET done_at = 1 WHERE id = ?", w.BOT);
      w.sql.exec("UPDATE _owed SET at = 0");
      await w.org.drain();
      expect(w.gave).toEqual([]);
      expect(w.sql.exec("SELECT id FROM note WHERE session_id = ?", w.BOT)).toEqual([]);
    });
  });

  it("the owner's own change of the entry is their latest word: it ends a no, and a yes not written yet", async () => {
    await world(TWO, async (w) => {
      const entry = { bot: w.BOT, kind: "connection", id: "conn_1" } as const;
      const rev = () => w.sql.exec<{ r: number }>("SELECT grants_rev AS r FROM session WHERE id = ?", w.BOT)[0]!.r;
      await w.answer(ana(), await w.raised(w.ben), { option: 1 });
      // Taking away what the bot never had changes nothing.
      expect(await w.org.writeGrant(ana(), { ...entry, op: "delete" }, {})).toMatchObject({ ok: true });
      expect(why(await w.ask(w.cat))).toEqual([409, "declined"]);
      expect(await w.org.writeGrant(ana(), { ...entry, op: "put", rev: rev() }, {})).toMatchObject({ ok: true });
      w.store.held = true;
      expect(await w.org.writeGrant(ana(), { ...entry, op: "delete" }, {})).toMatchObject({ ok: true });

      const id = await w.raised(w.cat);
      w.store.answer = "down";
      await w.answer(ana(), id, { option: 0 });
      await w.org.drain();
      await w.told();
      expect(await w.org.writeGrant(ana(), { ...entry, op: "delete" }, {})).toMatchObject({ ok: true });
      w.gave.length = 0;
      w.store.answer = true;
      w.sql.exec("UPDATE _owed SET at = 0");
      expect(await texts(w)).toEqual([expect.stringContaining("Linear could not be given")]);
      expect(w.gave).toEqual([]);
    });
  });

  it("a secret given tells whoever asked where it is, and nothing of its value", async () => {
    await world(TWO, async (w) => {
      for (const [id, file, where] of [["STRIPE_KEY", false, "it is in $STRIPE_KEY,"], ["CERT", true, "$CERT is the path of a file with it,"]] as const) {
        for (const sid of [w.ben, w.cat]) expect((await w.ask(sid, { kind: "secret", id })).status).toBe(200);
        const rev = w.sql.exec<{ r: number }>("SELECT grants_rev AS r FROM session WHERE id = ?", w.BOT)[0]!.r;
        expect(await w.org.writeGrant(ana(), { bot: w.BOT, kind: "secret", id, op: "put", rev, secret: { value: "sk_live_1", file } }, {})).toMatchObject({ ok: true });
        const told = await w.told();
        expect(told.map(([, text]) => text)).toEqual([expect.stringContaining(where), expect.stringContaining(where)]);
        expect(JSON.stringify(told)).not.toContain("sk_live_1");
      }
    });
  });

  it("asks for nothing while it takes no message", async () => {
    for (const [change, reason] of [["UPDATE session SET done_at = 1 WHERE bot_audience IS NOT NULL", "bot_ended"], [`INSERT INTO departed (member, at) VALUES ('${ANA}', 1)`, "bot_suspended"]] as const) {
      await world(TWO, async (w) => {
        w.sql.exec(change);
        expect(why(await w.ask(w.ben))).toEqual([409, reason]);
        expect(w.sql.exec("SELECT id FROM need")).toHaveLength(0);
      });
    }
  });

  it("puts the bot's reason to its owner as one plain line", async () => {
    await world(TWO, async (w) => {
      const id = await w.raised(w.ben, { reason: "# To **see**\n[the ticket](https://evil.test) at https://evil.test/x \u202Enow" });
      expect(JSON.parse(w.need(id).proposal!).asked.reason).toBe("To see the ticket at (link) now");
      expect((await w.ask(w.cat, { reason: " \n " })).status).toBe(400);
    });
    for (const [reason, line] of [
      ["[click]*(//evil.test/x)", "click"],
      ["see //evil.test/x", "see (link)"],
      ["_*_b_*_", "b"],
      ["# # x", "x"],
      ["# One\n- two", "One two"],
      ["www.evil.test or mailto:a@evil.test", "(link) or (link)"],
      ["ht*tps://evil.test", "ht(link)"],
      ["reads 3 - 1, a_b and 24/7", "reads 3 - 1, a_b and 24/7"],
    ] as const)
      expect(plainLine(reason, 200), reason).toBe(line);
    expect(plainLine("www.a ".repeat(33), 200).length).toBeLessThanOrEqual(200);
  });

  it("says so when the connection is gone by the time of the yes", async () => {
    await world(TWO, async (w) => {
      const id = await w.raised(w.ben);
      w.store.answer = false;
      await w.answer(ana(), id, { option: 0 });
      expect(await texts(w)).toEqual([expect.stringContaining("could not be given")]);
      expect(w.sql.exec<{ what: string }>("SELECT what FROM note WHERE session_id = ?", w.BOT).map((r) => r.what)).toEqual([expect.stringContaining("was not given Linear as Ana: it is no longer")]);
    });
  });

  it("is for a session beneath a published bot, by its own agent; an ordinary thread asks its person", async () => {
    await world(TWO, async (w) => {
      expect((await w.ask(w.ben, {}, w.cat)).status).toBe(404);
      const mine = "cs_00000000000fff01";
      await w.org.createSession(ana(), { id: mine });
      expect(why(await w.ask(mine))).toEqual([409, "not_published"]);
      expect(w.sql.exec("SELECT id FROM need")).toHaveLength(0);
    });
    await world(TWO, async (w) => expect(why(await w.ask(w.ben))).toEqual([409, "already_given"]), "given");
    await world(TWO, async (w) => expect(why(await w.ask(w.ben, { id: `cn_${"a".repeat(32)}` }))).toEqual([400, "not_a_service"]), "no_service");
  });

  it("asks for a repository the organization's GitHub App reaches, by name, to read; a yes gives that one", async () => {
    await world(TWO, async (w) => {
      const id = await w.raised(w.ben, { kind: "repository", id: "acme/billing" });
      expect(JSON.parse(w.need(id).proposal!)).toMatchObject({ kind: "repository", id: "77", rights: "read" });
      expect(why(await w.ask(w.ben, { kind: "repository", id: "acme/web" }))).toEqual([409, "already_given"]);
      // One it does not reach is answered the same, and the owner is told, of a few a day.
      expect(await w.ask(w.ben, { kind: "repository", id: "other/secret" })).toMatchObject({ status: 200, body: { value: { label: "other/secret" } } });
      for (let i = 0; i < 8; i++) await w.ask(w.ben, { kind: "repository", id: `other/r${i}` });
      const notes = w.sql.exec<{ what: string }>("SELECT what FROM note WHERE session_id = ? ORDER BY created_at, at_seq", w.BOT).map((n) => n.what);
      expect(notes).toHaveLength(5);
      expect(notes.join()).toContain("asked for other/secret, and the organization's GitHub App does not reach it");
      expect(w.sql.exec("SELECT id FROM need")).toHaveLength(1);
      expect((await w.ask(w.ben, { kind: "repository", id: "acme" })).status).toBe(400);
      await w.answer(ana(), id, { option: 0 });
      expect(w.gave).toEqual([{ bot: w.BOT, owner: ANA, kind: "repository", id: "77", asked: true }]);
    });
  });

  it("for a bot everyone talks to needs an owner who is an admin, when asked and when answered", async () => {
    await world("org", async (w) => {
      expect(why(await w.ask(w.ben))).toEqual([409, "owner_cannot_give"]);
      expect(w.sql.exec("SELECT id FROM need")).toHaveLength(0);
      w.sql.exec("UPDATE meta SET admins = ? WHERE k = 1", JSON.stringify([ANA]));
      const id = await w.raised(w.ben);
      w.sql.exec("UPDATE meta SET admins = '[]' WHERE k = 1");
      expect(await w.answer(ana(), id, { option: 0 })).toMatchObject({ reason: "owner_cannot_give" });
      expect([w.need(id).state, w.gave]).toEqual(["open", []]);
      expect(await w.answer(ana(), id, { option: 1 })).not.toHaveProperty("code");
    });
  });
});
