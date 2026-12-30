// Design 029 (the move, F6): calls a log owes when it is moved are made by the object it moved to, and
// are read here where they land: the real Slack actor's marks and its queue of reaction posts, the real Org's surfaces,
// the session's version and what Org tells others. Then the same calls again, as a send whose answer was lost.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { SessionSurface } from "../src/api-objects/objects.js";
import type { Principal } from "../src/auth/principal.js";
import { owed } from "../src/durable/outbox.js";
import type { Sql } from "../src/durable/sql.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { moveOne } from "../src/actors/relocate.js";
import { moveDoor, movePort, pickTarget } from "../src/actors/relocate-transport.js";
import type { SessionLogDurableObject } from "../src/actors/session-log/durable-object.js";
import type { SlackDurableObject } from "../src/actors/slack/durable-object.js";
import { turnIdFor } from "../src/ids/slack-ids.js";
import { surfaceIdFor } from "../src/ids/surface-ids.js";

const bound = env as unknown as { SESSION_LOG: DurableObjectNamespace<SessionLogDurableObject>; SLACK: DurableObjectNamespace<SlackDurableObject>; ORGS: DurableObjectNamespace<OrgDurableObject> };
const ORG = "org_f6";
const SID = "cs_f600000000000001";
const KEY = "T1:C1:1700.1";
const inside = <O, T>(stub: DurableObjectStub<O & Rpc.DurableObjectBranded>, fn: (instance: O, state: DurableObjectState) => T | Promise<T>) => runInDurableObject(stub as never, fn as never) as Promise<T>;

describe("calls a moved log owed", () => {
  it("land once at Slack and at Org from the object it moved to, and change nothing when made again", async () => {
    const slack = bound.SLACK.getByName(ORG);
    const org = bound.ORGS.getByName(ORG);
    const key1 = (id: string): Principal => ({ org: ORG, subject: "usr_a", kind: "key", via: "api", scopes: [], audiences: ["org", "member:usr_a"], admin: false, credential: { id, expiresAt: null } });

    // Org: a real one, with what it calls recorded. The session was made by one API key.
    const told: unknown[][] = [];
    await inside(org, async (instance) => {
      const rec = (call: string) => async (...args: unknown[]) => void told.push([call, ...args]);
      instance.out = {
        computer: () => ({ start: rec("Computer.start"), stop: rec("Computer.stop"), setAccess: rec("Computer.setAccess"), setSurfaces: rec("Computer.setSurfaces"), changed: rec("Computer.changed"), accessCarry: async () => ({ accessDefault: null, apiAccessDefault: null }) }),
        log: () => ({ setAccess: rec("SessionLog.setAccess"), destroy: rec("SessionLog.destroy"), events: async () => ({ ok: false, code: "not_found" }), accept: async (_p: unknown, entry: { id: string }) => ({ ok: true, id: entry.id, duplicate: false, outcome: { state: "waiting" } }) }),
        slack: () => ({ announce: async () => ({ threadKey: KEY }), notify: rec("Slack.notify"), sessionGone: rec("Slack.sessionGone"), dropBotApp: async () => ({ ok: true }), botsInSlack: async () => ({}), askOwner: rec("Slack.askOwner") }),
        live: () => ({ publish: async (stream: string, frame: unknown) => (told.push(["Live.publish", stream, frame]), { head: "" }) }),
        created: rec("usage.created"),
        installationIndexed: rec("installation.indexed"),
        boardRepository: async () => null,
        account: () => null,
        attachments: () => null,
        fetch,
      } as never;
      await instance.createSession(key1("key_1"), { id: SID });
      await instance.drain();
    });
    const atOrg = () =>
      inside(org, async (instance, state) => {
        await instance.drain();
        const session = ((await instance.getSession(key1("key_1"), SID)) as unknown as { session: { surfaces: SessionSurface[] } }).session;
        return {
          version: state.storage.sql.exec<{ version: number }>("SELECT version FROM session WHERE id = ?", SID).one().version,
          surfaces: session.surfaces.map((f) => `${f.kind}:${f.link.client ?? ""}`),
          setSurfaces: told.filter((c) => c[0] === "Computer.setSurfaces").length,
          published: told.filter((c) => c[0] === "Live.publish").length,
        };
      });

    // Slack: a real one. The session's thread holds two messages: the first has its 👀, the second does not yet.
    await slack.forHost();
    await inside(slack, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT OR REPLACE INTO meta (k, imported) VALUES (1, 1)");
      sql.exec("INSERT INTO thread (key, session_id) VALUES (?, ?)", KEY, SID);
      sql.exec("INSERT INTO marks (thread_key, ts, eyes) VALUES (?, '1700.1', 1), (?, '1700.2', 0)", KEY, KEY);
    });
    const atSlack = () =>
      inside(slack, (_instance, state) => ({
        marks: state.storage.sql.exec("SELECT ts, eyes, waits, message_seq FROM marks ORDER BY rowid").toArray(),
        // Every post this actor ever owed, sent or not: the queue's counter.
        posts: state.storage.sql.exec<{ seq: number }>("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = '_owed'), 0) AS seq").one().seq,
        reactions: state.storage.sql.exec<{ body: string }>("SELECT body FROM _owed WHERE call = 'post' ORDER BY n").toArray().map((row) => { const post = JSON.parse(row.body) as { method: string; body: { timestamp: string } }; return `${post.method}:${post.body.timestamp}`; }),
      }));

    // The log, by its name, with its real peers.
    const a = bound.SESSION_LOG.getByName(SID);
    await a.append({ sessionId: SID, organizationId: ORG }, 1, [{ id: "ev_f600000000000001", seq: 1, createdAt: new Date().toISOString(), sessionId: SID, turnId: null, type: "x.y", actor: null, data: {} }] as never);
    await inside(a, (instance) => instance.flush(Date.now() + 120_000));
    const t1 = await turnIdFor(KEY, "1700.1");
    const said = [{ is: "began", turnId: t1, seq: 1 }, { is: "steered", id: await turnIdFor(KEY, "1700.2"), messageSeq: 2, turnId: t1 }];
    const surface = { id: await surfaceIdFor(SID, "api", "key_2"), kind: "api", link: { slack: null, client: "key_2" } };
    // Owed and not yet due, as calls still waiting when the object is moved: nothing is sent here.
    const owe = (log: DurableObjectStub<SessionLogDurableObject>) =>
      inside(log, (instance) => {
        const db = (instance as unknown as { db: Sql }).db;
        owed.add(db, { group: "progress", call: "progress", body: { said }, at: Date.now() + 60_000 });
        owed.add(db, { group: "surface", call: "surface", body: { surface }, at: Date.now() + 60_000 });
      });
    // Every call an object's receiver answered, counted where the object makes it.
    const sent: Record<string, string[]> = { a: [], b: [] };
    const counted = (log: DurableObjectStub<SessionLogDurableObject>, as: "a" | "b") =>
      inside(log, (instance) => {
        const sender = instance as unknown as { send: (call: string, body: unknown) => Promise<void> };
        const real = sender.send;
        sender.send = async (call, body) => {
          await real(call, body);
          sent[as]!.push(call);
        };
      });
    await counted(a, "a");
    await owe(a);
    const before = { org: await atOrg(), slack: await atSlack() };
    expect([before.slack.posts, before.slack.reactions]).toEqual([0, []]);
    expect(before.org.surfaces).toEqual(["api:key_1", "app:"]);

    const leftBefore = [...sent.a!];

    // Moved with both calls owed and unsent.
    const target = pickTarget(bound.SESSION_LOG as never);
    const moved = await moveOne((id) => movePort(bound.SESSION_LOG as never, id), moveDoor(bound.SESSION_LOG as never, SID) as never, { attempt: "at_f6", target, hint: null });
    expect(moved.outcome).toBe("active");
    const b = bound.SESSION_LOG.get(bound.SESSION_LOG.idFromString(target));
    await counted(b, "b");

    // The owner sends them.
    await inside(b, (instance) => instance.flush(Date.now() + 120_000));
    const once = { org: await atOrg(), slack: await atSlack(), called: [...sent.b!].sort() };
    // Each call made once, and each answered once.
    expect(once.called).toEqual(["progress", "surface"]);
    expect(once.slack.marks).toEqual([{ ts: "1700.2", eyes: 1, waits: "steered", message_seq: 2 }]);
    expect(once.slack.posts).toBe(2);
    expect(once.org.surfaces).toEqual(["api:key_1", "app:", "api:key_2"]);
    expect(once.org.version - before.org.version).toBe(1);
    expect(once.org.setSurfaces - before.org.setSurfaces).toBe(1);
    expect(once.org.published - before.org.published).toBe(1);

    // The same two calls again (the answer to the first send was lost): the receivers hold what they held.
    await owe(b);
    await inside(b, (instance) => instance.flush(Date.now() + 120_000));
    const twice = { org: await atOrg(), slack: await atSlack(), called: [...sent.b!].sort() };
    expect(twice.called).toEqual(["progress", "progress", "surface", "surface"]);
    expect(twice.slack).toEqual(once.slack);
    expect(twice.org).toEqual(once.org);
    // The object left behind made neither call: what it sent while it owned the log, and nothing since.
    expect(sent.a).toEqual(leftBefore);
  });
});
