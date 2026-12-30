import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import { accessOf } from "../src/actors/org/access.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { conversationId, personKey } from "../src/actors/org/conversations.js";
import { acceptSummary } from "../src/actors/org/feed.js";
import { readLinks } from "../src/actors/org/links.js";
import { readSession } from "../src/actors/org/records.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { reach, seesSession } from "../src/actors/org/who-may.js";
import type { Summary } from "../src/actors/session-log/contract.js";
import type { Sql } from "../src/durable/sql.js";
import { member, noGrants, withActor } from "./org.test.js";
import { open, publish } from "./published-bot.js";

/**
 * Nothing is started beneath a published bot from outside it, nothing moves into or out of it, nothing beneath it becomes
 * a bot, and nothing gives it a thread to read (design 031 2, guarantee 4). One test for each way in and out.
 * Permissions: a way across lets a bot others talk to act as its owner, or read what is theirs.
 */

const [PUB, WORK, DEEP, OWN, UNDER] = ["cs_0000000000000d01", "cs_0000000000000d02", "cs_0000000000000d03", "cs_0000000000000d04", "cs_0000000000000d05"] as const;
const NEW = "cs_0000000000000d09";
const OTHER = "cs_0000000000000d06";
const MINE = conversationId(PUB, personKey("usr_a"));
const agentOf = (p: Principal, id: string): Principal => ({ ...p, subject: id, kind: "agent", via: "agent", audiences: [], session: id });
const boundary = { code: "refused", reason: "bot_boundary" };
const notFound = { code: "not_found" };

type World = { org: OrgDurableObject; sql: Sql; a: Principal; send: (p: Principal, name: string, args: object) => Promise<any>; at: (id: string) => string | null; subject: (id: string) => string | null };

/** The published bot with a thread beneath it and one beneath that; and, outside it, a thread of its owner's with one beneath. */
async function world(name: string, fn: (w: World) => Promise<void>): Promise<void> {
  await withActor(name, async (org, _fakes, sql) => {
    const a = member("usr_a", name);
    await org.createSession(a, { id: OWN });
    await org.createSession(a, { id: UNDER, parent: OWN });
    publish(sql, PUB, name, OWN);
    open(sql, PUB);
    expect(await org.createSession(agentOf(a, PUB), { id: WORK, input: "Look" })).toMatchObject({ ok: true });
    expect(await org.createSession(agentOf(a, WORK), { id: DEEP, input: "Closer" })).toMatchObject({ ok: true });
    let n = 0;
    const send = async (p: Principal, mutation: string, args: object) => {
      const r = (await org.mutate(p, { name: mutation, args, idem: `m${(n += 1)}` })) as { error?: unknown };
      return r.error ?? r;
    };
    await fn({ org, sql, a, send, at: (id) => readSession(sql, id)!.parent_session, subject: (id) => readSession(sql, id)!.subject });
  });
}

describe("starting a thread", () => {
  it("beneath the bot is refused to an agent of its owner, which does not see it, and to its owner by hand", () =>
    world("fence-start-in", async ({ org, sql, a }) => {
      for (const parent of [PUB, WORK]) {
        expect(await org.createSession(agentOf(a, OWN), { id: NEW, parent, input: "x" })).toMatchObject(notFound);
        expect(await org.createSession(a, { id: NEW, parent, input: "x" })).toMatchObject(boundary);
      }
      expect(readSession(sql, NEW)).toBeNull();
    }));

  it("outside the bot is refused to an agent beneath it, at the top level and under its owner's thread; beneath it, it is not", () =>
    world("fence-start-out", async ({ org, sql, a, at, subject }) => {
      for (const from of [PUB, MINE, WORK]) {
        expect(await org.createSession(agentOf(a, from), { id: NEW, parent: null, input: "x" })).toMatchObject(boundary);
        expect(await org.createSession(agentOf(a, from), { id: NEW, parent: OWN, input: "x" })).toMatchObject(notFound);
      }
      expect(readSession(sql, NEW)).toBeNull();
      expect(await org.createSession(agentOf(a, MINE), { id: NEW, input: "x" })).toMatchObject({ ok: true });
      expect([at(NEW), subject(NEW)]).toEqual([PUB, `bot:${PUB}`]);
    }));
});

describe("moving a thread", () => {
  it("by an agent (`place`) crosses neither way, nor does its proposal to", () =>
    world("fence-place", async ({ a, send, at }) => {
      expect(await send(agentOf(a, OWN), "thread.place", { sid: OWN, parent: PUB })).toMatchObject(notFound);
      expect(await send(agentOf(a, UNDER), "thread.place", { sid: UNDER, parent: PUB })).toMatchObject(notFound);
      expect(await send(agentOf(a, WORK), "thread.place", { sid: WORK, parent: null })).toMatchObject(boundary);
      expect(await send(agentOf(a, WORK), "thread.place", { sid: WORK, parent: OWN })).toMatchObject(notFound);
      for (const parent of [null, OWN]) expect(await send(agentOf(a, WORK), "proposal.create", { proposalId: `prp_${"0".repeat(16)}`, kind: "move", target: WORK, what: "Move it", args: { parent } })).toMatchObject(boundary);
      expect([at(OWN), at(UNDER), at(WORK)]).toEqual([null, OWN, PUB]);
    }));

  it("by its owner's drag crosses neither way, and is free within the bot", () =>
    world("fence-drag", async ({ a, send, at }) => {
      for (const [sid, parent] of [[UNDER, PUB], [UNDER, WORK], [OWN, PUB], [WORK, null], [WORK, OWN], [DEEP, null], [DEEP, UNDER]] as const) expect(await send(a, "thread.place", { sid, parent })).toMatchObject(boundary);
      expect(await send(a, "thread.place", { sid: PUB, parent: OWN })).toMatchObject({ reason: "not_top" });
      expect([at(OWN), at(UNDER), at(WORK), at(DEEP), at(PUB)]).toEqual([null, OWN, PUB, WORK, null]);
      expect(await send(a, "thread.place", { sid: DEEP, parent: PUB })).toHaveProperty("opId");
      expect(at(DEEP)).toBe(PUB);
    }));

  it("by Undo stays beneath the bot where the thread it was under is gone", () =>
    world("fence-undo", async ({ a, send, at }) => {
      const { opId } = await send(a, "thread.place", { sid: DEEP, parent: PUB });
      expect(await send(a, "thread.delete", { sid: WORK, threads: "delete" })).not.toHaveProperty("code");
      expect(await send(a, "undo", { opId })).not.toHaveProperty("code");
      expect(at(DEEP)).toBe(PUB);
    }));

  it("by deleting what it is beneath and keeping it is refused", () =>
    world("fence-keep", async ({ sql, a, send, at }) => {
      expect(await send(a, "thread.delete", { sid: WORK, threads: "keep" })).toMatchObject(boundary);
      expect([at(WORK), at(DEEP)]).toEqual([PUB, WORK]);
      expect(await send(a, "thread.delete", { sid: WORK, threads: "delete" })).not.toHaveProperty("code");
      expect([WORK, DEEP].map((id) => readSession(sql, id))).toEqual([null, null]);
    }));
});

it("Undo of a move puts a thread back beneath the bot, not beneath another's thread that has the old place's id by now", () =>
  world("fence-undo-reused", async ({ org, a, send, at }) => {
    const { opId } = (await send(a, "thread.place", { sid: DEEP, parent: PUB })) as { opId: string };
    expect(await send(a, "thread.delete", { sid: WORK, threads: "delete" })).not.toHaveProperty("code");
    expect(await org.createSession(a, { id: WORK })).toMatchObject({ ok: true });
    expect(await send(a, "undo", { opId })).not.toHaveProperty("code");
    expect(at(DEEP)).toBe(PUB);
  }));

it("what the bot works on is shared with nobody", () =>
  world("fence-share", async ({ org, sql, a, send }) => {
    for (const sid of [WORK, DEEP, MINE, PUB]) {
      expect(await send(a, "thread.writers", { sid, writers: "members" })).toMatchObject({ code: "refused", reason: "bot_access" });
      expect(await org.patchSession(a, sid, { access: { mode: "org", people: [] } })).toMatchObject({ reason: "bot_access" });
      expect(await org.getSession(a, sid)).toMatchObject({ session: { canManageAccess: false } });
      expect([readSession(sql, sid)!.audience, readSession(sql, sid)!.writers]).toEqual(["member:usr_a", '["user:usr_a"]']);
    }
  }));

it("`set_bot` makes nothing beneath the bot a bot, for its agent or its owner", () =>
  world("fence-set-bot", async ({ sql, a, send }) => {
    for (const p of [agentOf(a, WORK), agentOf(a, PUB), a]) expect(await send(p, "thread.bot", { sid: WORK, bot: true })).toMatchObject({ code: "refused", reason: "not_top" });
    expect(readSession(sql, WORK)!.bot).not.toBe(1);
  }));

it("a link its owner writes lets the bot read nothing, not even a thread the organization reads, and lets no other agent read the bot's", () =>
  world("fence-link", async ({ org, sql, a }) => {
    const link = (id: string) => `https://app.test/computer/work/t/${id}`;
    const says = async (id: string, text: string) => {
      acceptSummary(sql, Date.now(), { sessionId: id, revision: 900, summary: { ...emptySummary({}, "x"), revision: 900 } as Summary, occurrences: [{ epoch: 1, seq: 1, kind: "message.received", by: "user:usr_a", at: Date.now() }] });
      const events = async (of: string) =>
        ({ ok: true, hasMore: false, lastSeq: 1, syncedAt: null, cursor: "c", events: of === id ? [{ seq: 1, sessionId: id, createdAt: new Date().toISOString(), type: "message.received", actor: { id: "usr_a", via: "app" }, data: { input: text } }] : [] }) as never;
      for (let i = 0; i < 5; i++) await readLinks(sql, events);
      return sql.exec("SELECT to_session, grants FROM link WHERE from_session = ?", id);
    };
    // Of the bot's there, they give nothing: its owner reads those in the app.
    expect(await says(OWN, [PUB, MINE, WORK].map(link).join(" "))).toEqual([PUB, MINE, WORK].map((to_session) => ({ to_session, grants: 0 })));
    for (const s of [PUB, MINE, WORK]) {
      expect(seesSession(sql, agentOf(a, OWN), readSession(sql, s)!)).toBe(false);
      expect(seesSession(sql, a, readSession(sql, s)!)).toBe(true);
    }
    // Read by the organization, so that only the line keeps it from the bot.
    expect(await org.patchSession(a, OWN, { access: { mode: "org", people: [] } })).not.toHaveProperty("code");
    expect(await says(MINE, `${link(OWN)} ${link(UNDER)}`)).toEqual([{ to_session: OWN, grants: 0 }, { to_session: UNDER, grants: 0 }]);
    expect(seesSession(sql, agentOf(a, MINE), readSession(sql, OWN)!)).toBe(false);
    // The same words in a thread of the owner's do.
    expect(await says(UNDER, link(OWN))).toEqual([{ to_session: OWN, grants: 1 }]);
  }));

describe("the owner's actor", () => {
  it("sends the owner's words to their conversation with the bot, which is not given the thread they were written in (`sent_from`)", () =>
    world("fence-route", async ({ sql, a, send, at, subject }) => {
      const say = async () => (await send(a, "say", { text: "What shipped?", from: { sid: OWN, seq: 1 } })).value.opId as string;
      const opId = await say();
      const actor = agentOf(a, sql.exec<{ session_id: string }>("SELECT session_id FROM actor WHERE owner = 'usr_a'")[0]!.session_id);
      expect(await send(actor, "route.answer", { opId, to: WORK })).toMatchObject(notFound);
      expect(await send(actor, "route.answer", { opId, under: WORK })).toMatchObject(notFound);
      expect(await send(actor, "route.answer", { opId, under: PUB })).toMatchObject(boundary);
      expect(await send(actor, "route.answer", { opId, to: PUB })).toMatchObject({ value: { sid: MINE } });
      expect(sql.exec("SELECT 1 FROM sent_from")).toEqual([]);
      expect(accessOf(sql, OWN)!.readers).not.toContain(`agent:${MINE}`);
      // "Not that": what it started elsewhere is not put beneath the bot either.
      const other = await say();
      const { sid } = (await send(actor, "route.answer", { opId: other })).value;
      expect(await send(a, "route.correct", { opId: other, under: PUB })).toMatchObject(boundary);
      expect([at(sid), subject(sid)]).toEqual([null, null]);
    }));

  it("sends words written in one of the bot's threads elsewhere, and lets no thread there read where they were written", () =>
    world("fence-route-out", async ({ sql, a, send }) => {
      const { opId } = (await send(a, "say", { text: "Fix this", from: { sid: WORK, seq: 1 } })).value;
      const actor = agentOf(a, sql.exec<{ session_id: string }>("SELECT session_id FROM actor WHERE owner = 'usr_a'")[0]!.session_id);
      expect(await send(actor, "route.answer", { opId, to: OWN })).toMatchObject({ value: { sid: OWN } });
      expect(sql.exec("SELECT 1 FROM sent_from")).toEqual([]);
      expect(accessOf(sql, WORK)!.readers).not.toContain(`agent:${OWN}`);
    }));

  it("neither reads nor arranges anything of the bot", () =>
    world("fence-actor", async ({ sql, a, send, at }) => {
      const { opId } = (await send(a, "say", { text: "Tidy up" })).value;
      const id = sql.exec<{ session_id: string }>("SELECT session_id FROM actor WHERE owner = 'usr_a'")[0]!.session_id;
      const actor = agentOf(a, id);
      for (const s of [PUB, MINE, WORK, DEEP]) {
        expect(reach(sql, actor, readSession(sql, s)!)).toBeNull();
        expect(accessOf(sql, s)!.readers).not.toContain(`agent:${id}`);
      }
      expect(reach(sql, actor, readSession(sql, OWN)!)).toBe("arrange");
      const out = await send(actor, "work.edit", { opId, why: "Asked", items: [{ thread: UNDER, under: PUB }, { thread: PUB, title: "Mine" }, { thread: WORK, under: null }] });
      expect(out.value.items.map((i: { reason?: string }) => i.reason)).toEqual(["bot_boundary", "bot_boundary", "not_found"]);
      expect([at(UNDER), at(WORK), readSession(sql, PUB)!.title]).toEqual([OWN, PUB, null]);
    }));
});

it("a schedule's run beneath the bot acts as the bot", () =>
  world("fence-schedule", async ({ sql, a, send, at, subject }) => {
    const made = await send(a, "schedule.set", { sid: WORK, when: { type: "cron", cron: "0 9 * * *", timezone: "UTC" }, input: "Check", action: { type: "session" } });
    await send(a, "schedule.fire", { sid: WORK, scheduleId: made.value.id });
    const run = sql.exec<{ run_session: string }>("SELECT run_session FROM schedule_run WHERE run_session IS NOT NULL")[0]!.run_session;
    expect([at(run), subject(run)]).toEqual([WORK, `bot:${PUB}`]);
  }));

describe("a repository a thread names", () => {
  it("is reached with the bot's own grant beneath a published bot, with nothing once it takes no message, and with the organization's elsewhere", () =>
    withActor("fence-reach", async (org, fakes, sql) => {
      const asked: unknown[] = [];
      const given = { bot: PUB, installationId: "1", repositoryId: 101 };
      fakes.canUse = { ...noGrants, repositoryForBot: async (...q) => (asked.push(q), q[2] === "read" ? given : null) };
      await org.createSession(member("usr_a", "fence-reach"), { id: OWN });
      publish(sql, PUB, "fence-reach", OWN);
      expect(await org.reachOf(PUB, "acme/web", "read")).toEqual({ none: "bot_closed" });
      expect(asked).toEqual([]);
      open(sql, PUB);
      expect(await org.createSession(agentOf(member("usr_a", "fence-reach"), PUB), { id: WORK, input: "Look" })).toMatchObject({ ok: true });
      for (const id of [PUB, WORK]) expect([await org.reachOf(id, "acme/web", "read"), await org.reachOf(id, "acme/web", "write")]).toEqual([given, { none: "not_given" }]);
      expect(asked).toEqual([PUB, PUB].flatMap((bot) => [[bot, "acme/web", "read"], [bot, "acme/web", "write"]]));
      expect([await org.reachOf(OWN, "acme/web", "write"), await org.reachOf(NEW, "acme/web", "read")]).toEqual(["org", { none: "not_given" }]);
      sql.exec("UPDATE session SET done_at = 1 WHERE id = ?", PUB);
      for (const id of [PUB, WORK]) expect(await org.reachOf(id, "acme/web", "read")).toEqual({ none: "bot_ended" });
      expect(asked).toHaveLength(4);
    }));

  it("tells a published bot's thread of its pull request only where the bot may read, and a person's thread always", () =>
    withActor("fence-pulls", async (org, fakes, sql) => {
      const a = member("usr_a", "fence-pulls");
      const url = (repo: string) => `https://github.com/acme/${repo}/pull/7`;
      fakes.canUse = {
        ...noGrants,
        repositoryForBot: async (bot, name) => {
          if (name === "acme/down") throw new Error("no answer");
          return bot === PUB && name === "acme/web" ? { bot, installationId: "1", repositoryId: 101 } : null;
        },
      };
      await org.createSession(a, { id: OWN });
      publish(sql, PUB, "fence-pulls", OWN);
      open(sql, PUB);
      publish(sql, OTHER, "fence-pulls", OWN);
      open(sql, OTHER);
      expect(await org.createSession(agentOf(a, PUB), { id: WORK, input: "Look" })).toMatchObject({ ok: true });
      const threads = [["OWN", OWN], ["PUB", PUB], ["WORK", WORK], ["OTHER", OTHER]] as const;
      let n = 0;
      for (const [, sid] of threads)
        for (const repo of ["web", "secret", "down"])
          expect(await org.mutate(agentOf(a, sid), { name: "result.add", args: { resultId: `res_00000000000000${(n += 1) + 10}`, sid, kind: "pr", ref: url(repo), title: "Named" }, idem: `r${n}` })).not.toHaveProperty("error");
      const scheduled = await org.mutate(a, { name: "schedule.set", args: { scheduleId: "sch_0000000000000001", sid: WORK, when: { type: "event", event: "pull_request.merged", resultId: "res_0000000000000018" }, action: { type: "turn" }, input: "Tell them" }, idem: "s1" });
      expect(scheduled).not.toHaveProperty("error");
      for (const repo of ["web", "secret", "down"])
        await org.acceptPull({ url: url(repo), state: "merged", checks: null, title: "Its title", at: Date.now(), head: "a".repeat(40), draft: false });
      expect(sql.exec("SELECT 1 FROM schedule_run")).toEqual([]);
      const told = (sid: string) => sql.exec<{ ref: string; title: string; state: string | null; pull: string | null }>("SELECT ref, title, state, pull FROM result WHERE session_id = ? ORDER BY id", sid).map((r) => [r.title, r.state === "merged", r.pull?.includes("aaaa") ?? false]);
      const [heard, not] = [["Its title", true, true], ["Named", false, false]];
      expect(Object.fromEntries(threads.map(([name, sid]) => [name, told(sid)]))).toEqual({ OWN: [heard, heard, heard], PUB: [heard, not, not], WORK: [heard, not, not], OTHER: [not, not, not] });
    }));
});
