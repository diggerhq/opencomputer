import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { platformPrincipal, type Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { accessOf } from "../src/actors/org/access.js";
import { closedOf, ownerOfBot, stateOf } from "../src/actors/org/bot-state.js";
import { conversationId, conversationOf, personKey } from "../src/actors/org/conversations.js";
import { addNeed } from "../src/actors/org/needs.js";
import { readSession } from "../src/actors/org/records.js";
import { addBotState, STEPS } from "../src/actors/org/schema.js";
import { setRows } from "../src/actors/org/sessions.js";
import { ownerGone } from "../src/actors/org/schedule-turns.js";
import { transact } from "../src/actors/org/tx.js";
import type { SessionLogDurableObject as SessionLog } from "../src/actors/session-log/durable-object.js";
import { migrate } from "../src/durable/migrations.js";
import { surfaceIdFor } from "../src/ids/surface-ids.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { member, withActor } from "./org.test.js";
import { open, publish } from "./published-bot.js";

/**
 * What a bot is to others (design 031 1): who reads one, whom a published one acts as, and when it takes a message.
 * Permissions: a mistake here shares a private bot or lets an ended one work on.
 */

const [BOT, PUB, WORK, DEEP, THEIRS] = ["cs_0000000000000c01", "cs_0000000000000c02", "cs_0000000000000c03", "cs_0000000000000c04", "cs_0000000000000c05"] as const;
const MINE = conversationId(PUB, personKey("usr_a"));
const row = (sql: Sql, id: string) => readSession(sql, id)!;
const agentOf = (p: Principal, id: string): Principal => ({ ...p, subject: id, kind: "agent", via: "agent", audiences: [], session: id });
const no = (reason: string) => ({ error: { code: "refused", reason } });

describe("a published bot", () => {
  it("acts as itself with everything beneath it, whoever starts it, and is a bot for life", async () => {
    await withActor("state-subject", async (org, _fakes, sql) => {
      const a = member("usr_a", "state-subject");
      await org.createSession(a, { id: BOT });
      publish(sql, PUB, "state-subject", BOT);
      open(sql, PUB);
      expect(await org.createSession(agentOf(a, PUB), { id: WORK, input: "Look" })).toMatchObject({ ok: true });
      expect(await org.createSession(agentOf(a, WORK), { id: DEEP, input: "Closer" })).toMatchObject({ ok: true });
      expect([PUB, MINE, WORK, DEEP, BOT].map((id) => row(sql, id).subject)).toEqual([...Array(4).fill(`bot:${PUB}`), null]);
      expect(await org.mutate(a, { name: "thread.bot", args: { sid: PUB, bot: false }, idem: "b1" })).toMatchObject(no("published"));
      expect([stateOf(sql, row(sql, PUB)), row(sql, PUB).published_from]).toEqual(["published", BOT]);
      // Whose plan its models may run on: its owner's, in a conversation of another's too. A person's thread has none by this.
      const theirs = transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, PUB), "slack:T1:C1:1.1")).s.id;
      expect([PUB, MINE, WORK, DEEP, theirs, BOT].map((id) => ownerOfBot(sql, id))).toEqual([...Array(5).fill("usr_a"), null]);
    });
  });

  it("tells the computer whom each session it starts runs as, by the bot's name now, and of a person's that it is a person's", async () => {
    await withActor("state-start", async (org, fakes, sql) => {
      const a = member("usr_a", "state-start");
      await org.createSession(a, { id: BOT, input: "Mine" });
      publish(sql, PUB, "state-start");
      open(sql, PUB);
      expect(await org.mutate(a, { name: "thread.rename", args: { sid: PUB, title: "Triage" }, idem: "r1" })).not.toHaveProperty("error");
      await org.createSession(agentOf(a, PUB), { id: WORK, input: "Look" });
      await org.drain();
      const said = Object.fromEntries(fakes.calls.filter((c) => c[0] === "Computer.start").map((c) => c[1] as { session: { id: string }; bot: unknown }).map((spec) => [spec.session.id, spec.bot]));
      expect([said[WORK], said[BOT]]).toEqual([{ id: PUB, name: "Triage" }, null]);
    });
  });

  it("tells the computer the place in Slack a conversation is shown in, by its key; no other thread is told one", async () => {
    await withActor("state-place", async (org, fakes, sql) => {
      const a = member("usr_a", "state-place");
      await org.createSession(a, { id: BOT, input: "Mine" });
      publish(sql, PUB, "state-place");
      open(sql, PUB);
      await org.createSession(agentOf(a, PUB), { id: WORK, input: "Look" });
      const ana: Principal = { ...a, via: "slack", credential: { id: "slack:T1:UANA", expiresAt: null } };
      const wrote = (id: string, at: { channel: string; thread: string | null; root?: string }) => org.takeFromSlack(ana, { bot: PUB, team: "T1", text: "Hi", id, ...at });
      expect(await wrote("tn_0000000000a1", { channel: "C1", thread: "100.1" })).toMatchObject({ ok: true });
      expect(await wrote("tn_0000000000a2", { channel: "D1", thread: null, root: "10.1" })).toMatchObject({ ok: true });
      await org.drain();
      const specs = fakes.calls.filter((c) => c[0] === "Computer.start").map((c) => c[1] as { session: { id: string }; place?: unknown });
      const said = Object.fromEntries(specs.map((spec) => [spec.session.id, spec.place]));
      const [inChannel, inDirect] = [conversationId(PUB, "slack:T1:C1:100.1"), conversationId(PUB, "slack:T1:D1")];
      expect(said).toEqual({
        [BOT]: undefined,
        [WORK]: undefined,
        [inChannel]: { id: await surfaceIdFor(inChannel, "slack", "slack:T1:C1:100.1"), thread: { team: "T1", channel: "C1", ts: "100.1", bot: PUB } },
        [inDirect]: { id: await surfaceIdFor(inDirect, "slack", "slack:T1:D1"), thread: { team: "T1", channel: "D1", ts: null, bot: PUB } },
      });
    });
  });

  it("takes no message while it is being published, is suspended or has ended, for any thread of it; and tells each of their logs", async () => {
    await withActor("state-closed", async (org, fakes, sql) => {
      const a = member("usr_a", "state-closed");
      await org.createSession(a, { id: DEEP });
      publish(sql, PUB, "state-closed");
      expect(await org.createSession(agentOf(a, PUB), { id: WORK, input: "x" })).toMatchObject({ ok: false, reason: "bot_closed" });
      open(sql, PUB);
      expect(await org.createSession(agentOf(a, PUB), { id: WORK, input: "x" })).toMatchObject({ ok: true });
      const all = [PUB, MINE, WORK];
      const closed = () => all.map((id) => accessOf(sql, id)!.closed ?? null);
      const plans = () => all.map((id) => ownerOfBot(sql, id));
      const told = async () => {
        await org.drain();
        const ids = fakes.calls.filter((c) => c[0] === "SessionLog.setAccess").map((c) => JSON.stringify(c));
        fakes.calls.length = 0;
        return all.filter((id) => ids.some((c) => c.includes(id)));
      };
      expect(closed()).toEqual([null, null, null]);
      await told();

      const before = accessOf(sql, MINE)!.revision;
      transact(sql, Date.now(), (tx) => ownerGone(tx, "usr_a"));
      expect([closed(), stateOf(sql, row(sql, PUB)), await told()]).toEqual([Array(3).fill("bot_suspended"), "suspended", all]);
      expect(plans()).toEqual([null, null, null]);
      // A log keeps only what is later than what it holds.
      expect(accessOf(sql, MINE)!.revision).toBeGreaterThan(before);
      // Its owner is back in the organization.
      await org.createSession(a, { id: BOT });
      expect([closed(), await told()]).toEqual([[null, null, null], all]);
      expect(plans()).toEqual(Array(3).fill("usr_a"));

      expect(await org.mutate(a, { name: "thread.done", args: { sid: PUB }, idem: "d1" })).not.toHaveProperty("error");
      expect([closed(), await told()]).toEqual([Array(3).fill("bot_ended"), all]);
    });
  });

  it("is not opened again once it has ended, nor is anything beneath it: not by Reopen, Undo or a new thread", async () => {
    await withActor("state-ended", async (org, _fakes, sql) => {
      const a = member("usr_a", "state-ended");
      await org.createSession(a, { id: BOT });
      publish(sql, PUB, "state-ended");
      open(sql, PUB);
      await org.createSession(agentOf(a, PUB), { id: WORK, input: "x" });
      const done = (await org.mutate(a, { name: "thread.done", args: { sid: PUB }, idem: "d1" })) as { opId: string };
      expect(row(sql, WORK).done_at).not.toBeNull();
      for (const sid of [PUB, MINE, WORK]) expect(await org.mutate(a, { name: "thread.reopen", args: { sid }, idem: `r${sid}` })).toMatchObject(no("bot_ended"));
      for (const resolution of [undefined, "force", "rest"]) expect(await org.mutate(a, { name: "undo", args: { opId: done.opId, resolution }, idem: `u${resolution}` })).toMatchObject(no("bot_ended"));
      expect(await org.createSession(a, { id: DEEP, parent: PUB })).toMatchObject({ ok: false, reason: "bot_ended" });
      expect([PUB, MINE, WORK].map((id) => row(sql, id).done_at !== null)).toEqual([true, true, true]);
      expect(closedOf(sql, row(sql, WORK))).toBe("bot_ended");
    });
  });

  it("is refused by the log of each of its threads, for whoever writes, and taken once Org says it is open", async () => {
    const e = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject>; SESSION_LOG: DurableObjectNamespace<SessionLog> };
    const name = "state-log";
    const org = e.ORGS.getByName(name);
    const a = member("usr_a", name);
    await org.access(PUB);
    await runInDurableObject(org, (_o, state) => publish(sqlOf(state.storage), PUB, name));
    const say = (id: string, p: Principal, key: string, kind: "turn" | "dismiss" | "resume" = "turn") => e.SESSION_LOG.getByName(id).accept(p, { id: key, kind, body: kind === "turn" ? { input: "Hello" } : { entryId: "x" } });
    const closed = { ok: false, code: "refused", reason: "bot_closed" };
    expect(await say(MINE, a, "tn_000000000001")).toEqual(closed);
    expect(await say(PUB, platformPrincipal(name), "tn_000000000002")).toEqual(closed);
    // One that was suspended is not set going again either.
    expect(await say(MINE, a, "re_1", "resume")).toEqual(closed);
    // What stops or tidies is no message.
    expect(await say(MINE, a, "ds_1", "dismiss")).not.toMatchObject(closed);
    // Opened in Org, and the log not told yet: it asks before it refuses.
    await runInDurableObject(org, (_o, state) => void sqlOf(state.storage).exec("UPDATE session SET opened_at = 1 WHERE id = ?", PUB));
    expect(await say(PUB, platformPrincipal(name), "re_2", "resume")).toMatchObject({ ok: true });
    expect(await say(MINE, a, "tn_000000000003")).toMatchObject({ ok: true });
  });
});

describe("a bot shared before it was private to its owner", () => {
  it("is its owner's alone once its store takes the step, with all beneath it that its owner owns; who had it is kept, and a sharee's own thread is not touched", async () => {
    await withActor("state-shared", async (org, _fakes, sql) => {
      const [a, b] = [member("usr_a", "state-shared"), member("usr_b", "state-shared")];
      await org.createSession(a, { id: BOT });
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      const mine = conversationId(BOT, personKey("usr_a"));
      for (const id of [WORK, DEEP, THEIRS]) await org.createSession(agentOf(a, BOT), { id, input: "x" });
      // As a store of the build before has them: the bot narrowed to two people since DEEP was started, one of whom has a conversation with a question open.
      const two = '["user:usr_a","user:usr_b"]';
      const theirs = transact(sql, Date.now(), (tx) => conversationOf(tx, row(sql, BOT), personKey("usr_b"))).s.id;
      const share = (id: string, audience: string, writers: string) => transact(sql, Date.now(), (tx) => setRows(tx, row(sql, id), { audience, writers }));
      for (const id of [BOT, mine, theirs, WORK]) share(id, "org", two);
      share(DEEP, "org", '"members"');
      share(THEIRS, "org", '"members"');
      sql.exec("UPDATE session SET owner = 'usr_b' WHERE id = ?", THEIRS);
      sql.exec("UPDATE session SET done_at = 5 WHERE id = ?", DEEP);
      const need = transact(sql, Date.now(), (tx) => addNeed(tx, { sessionId: theirs, what: "Which one?", options: null, recommend: null, holds: null }));
      expect(await org.botNeeds(b, BOT)).toMatchObject({ ok: true, needs: [{ id: need }] });

      sql.exec("DROP INDEX session_published_from");
      for (const column of ["subject", "bot_audience", "published_from", "opened_at"]) sql.exec(`ALTER TABLE session DROP COLUMN ${column}`);
      sql.exec("UPDATE _migrations SET applied = ?", STEPS.indexOf(addBotState));
      migrate(sql, STEPS);
      await org.alarm();

      const alone = { audience: "member:usr_a", writers: '["user:usr_a"]' };
      for (const id of [BOT, mine, theirs, WORK, DEEP]) expect(row(sql, id)).toMatchObject(alone);
      expect(row(sql, THEIRS)).toMatchObject({ audience: "org", writers: '"members"' });
      expect(await org.botNeeds(b, BOT)).toMatchObject({ ok: false, code: "not_found" });
      expect(await org.botNeeds(a, BOT)).toMatchObject({ ok: true, needs: [{ id: need }] });

      const kept = sql.exec<{ id: string; args: string; audience: string }>("SELECT id, args, audience FROM op WHERE name = 'thread.writers' AND session_id = ?", BOT);
      expect(kept).toHaveLength(1);
      expect(kept[0]!.audience).toBe("member:usr_a");
      const was = (JSON.parse(kept[0]!.args) as { was: { sid: string; audience: string; writers: unknown }[] }).was;
      expect(was).toHaveLength(5);
      expect(was).toContainEqual({ sid: BOT, audience: "org", writers: ["user:usr_a", "user:usr_b"] });
      expect(was).toContainEqual({ sid: DEEP, audience: "org", writers: "members" });
      expect(await org.mutate(a, { name: "undo", args: { opId: kept[0]!.id, resolution: "force" }, idem: "u1" })).toMatchObject(no("no_inverse"));

      // Once: what its owner shares beneath it afterwards stays shared, whatever else is done to the bot.
      await org.mutate(a, { name: "thread.writers", args: { sid: WORK, writers: "members" }, idem: "w1" });
      sql.exec("UPDATE _alarm SET at = 0 WHERE purpose = 'age'");
      await org.alarm();
      const named = (await org.mutate(a, { name: "thread.rename", args: { sid: BOT, title: "Releases" }, idem: "n1" })) as { opId: string };
      await org.mutate(a, { name: "undo", args: { opId: named.opId }, idem: "u2" });
      expect(row(sql, WORK).writers).toBe('"members"');
      expect(row(sql, BOT)).toMatchObject(alone);
    });
  });

  it("stops being shared when a shared thread becomes one, and an Undo of the sharing does not bring it back", async () => {
    await withActor("state-become", async (org, _fakes, sql) => {
      const a = member("usr_a", "state-become");
      await org.createSession(a, { id: BOT });
      const op = (await org.mutate(a, { name: "thread.writers", args: { sid: BOT, writers: ["user:usr_a", "user:usr_b"] }, idem: "w1" })) as { opId: string };
      const back = (await org.mutate(a, { name: "undo", args: { opId: op.opId }, idem: "u1" })) as { opId: string };
      await org.mutate(a, { name: "thread.bot", args: { sid: BOT, bot: true }, idem: "b1" });
      await org.mutate(a, { name: "undo", args: { opId: back.opId, resolution: "force" }, idem: "u2" });
      expect(row(sql, BOT)).toMatchObject({ bot: 1, audience: "member:usr_a", writers: '["user:usr_a"]' });
    });
  });
});
