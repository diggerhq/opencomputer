// A session's surfaces in Org (design 022 3.1, 3.4, X14): the set a session is created with, a Slack
// thread announced, a surface a message was first written from, the carry of the sessions created
// before, and `dashboard` read as `app`.

import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { SessionSurface } from "../src/api-objects/objects.js";
import { appSurface, slackSurface, surfaceIdFor } from "../src/ids/surface-ids.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { carry } from "../src/actors/org/surfaces.js";
import { member, withActor } from "./org.test.js";

const kinds = (s: { surfaces?: SessionSurface[] }) => s.surfaces?.map((f) => f.kind);
const sessionOf = async (org: { getSession: (p: Principal, id: string) => Promise<unknown> }, p: Principal, id: string) =>
  ((await org.getSession(p, id)) as { session: { surfaces?: SessionSurface[]; origin: { type: string } } }).session;
const versionOf = (sql: { exec: <T>(q: string, ...a: unknown[]) => T[] }, id: string) => sql.exec<{ version: number }>("SELECT version FROM session WHERE id = ?", id)[0]!.version;

describe("Org: a session's surfaces", () => {
  it("creates a Slack session with its thread and app, and hands the set to its Computer", async () => {
    await withActor("sf-slack", async (org, fakes) => {
      const p: Principal = { ...member("usr_a", "sf-slack"), via: "slack" };
      const sid = "cs_0000000000000201";
      await org.createSession(p, { id: sid, slackThread: "T1:C1:1.1", origin: { type: "slack", client: null, slack: null } });
      const s = await sessionOf(org, p, sid);
      expect(s.surfaces).toEqual([
        { ...(await slackSurface(sid, "T1:C1:1.1"))!, since: expect.any(String) },
        { ...(await appSurface(sid)), since: expect.any(String) },
      ]);
      expect(s.surfaces![0]!.link.slack).toEqual({ team: "T1", channel: "C1", ts: "1.1" });
      await org.drain();
      const start = fakes.calls.find((c) => c[0] === "Computer.start")![1] as { session: { surfaces: SessionSurface[] } };
      expect(kinds(start.session)).toEqual(["slack", "app"]);
      // Created with its set: nothing more to push.
      expect(fakes.calls.filter((c) => c[0] === "Computer.setSurfaces")).toEqual([]);
    });
  });

  it("an agent's thread starts with app; its announced Slack thread is connected, stamped and pushed", async () => {
    await withActor("sf-announce", async (org, fakes, sql) => {
      const a = member("usr_a", "sf-announce");
      const parent = "cs_0000000000000202";
      const child = "cs_0000000000000203";
      // A parent in Slack: its agent's thread is announced there.
      await org.createSession(a, { id: parent, slackThread: "T1:C1:1.1" });
      const agent: Principal = { ...a, subject: parent, kind: "agent", via: "agent", audiences: [], session: parent };
      await org.createSession(agent, { id: child, input: "Look into it" });
      const before = await sessionOf(org, a, child);
      expect(kinds(before)).toEqual(["app"]);
      const was = versionOf(sql, child);
      await org.drain();
      const after = await sessionOf(org, a, child);
      expect(kinds(after)).toEqual(["app", "slack"]);
      expect(after.surfaces![1]!.id).toBe(await surfaceIdFor(child, "slack", "T1:C1:1.2"));
      expect(versionOf(sql, child)).toBeGreaterThan(was);
      expect(fakes.calls.filter((c) => c[0] === "Computer.setSurfaces")).toEqual([["Computer.setSurfaces", child, after.surfaces]]);
    });
  });

  it("an API key's session has the key's surface; another key's first message adds its row, once", async () => {
    await withActor("sf-api", async (org, fakes, sql) => {
      const key = (id: string): Principal => ({ ...member("usr_a", "sf-api"), kind: "key", via: "api", credential: { id, expiresAt: null } });
      const sid = "cs_0000000000000204";
      await org.createSession(key("key_1"), { id: sid });
      const created = await sessionOf(org, key("key_1"), sid);
      expect(created.surfaces?.map((f) => [f.kind, f.link.client])).toEqual([["api", "key_1"], ["app", null]]);
      expect(created.origin.type).toBe("api");
      await org.drain();
      fakes.calls.length = 0;
      const was = versionOf(sql, sid);

      const second = { id: await surfaceIdFor(sid, "api", "key_2"), kind: "api", link: { slack: null, client: "key_2" } };
      await org.addSurface(sid, second);
      await org.drain();
      const added = await sessionOf(org, key("key_1"), sid);
      expect(kinds(added)).toEqual(["api", "app", "api"]);
      const now = versionOf(sql, sid);
      expect(now).toBeGreaterThan(was);
      expect(fakes.calls.map((c) => c[0])).toContain("Computer.setSurfaces");

      // Again: nothing changes, nothing is pushed.
      fakes.calls.length = 0;
      await org.addSurface(sid, second);
      await org.drain();
      expect(versionOf(sql, sid)).toBe(now);
      expect(fakes.calls.filter((c) => c[0] === "Computer.setSurfaces")).toEqual([]);
      // A session that is gone takes none.
      await org.addSurface("cs_0000000000000299", second);
    });
  });

  it("an app session has app alone, its origin `app`", async () => {
    await withActor("sf-app", async (org) => {
      const a = member("usr_a", "sf-app");
      const sid = "cs_0000000000000205";
      await org.createSession({ ...a, via: "dashboard" }, { id: sid });
      const s = await sessionOf(org, a, sid);
      expect(kinds(s)).toEqual(["app"]);
      expect(s.origin.type).toBe("app");
    });
  });

  it("carries the sessions created before: their thread, opc, and app, connected at creation; tells each machine", async () => {
    await withActor("sf-carry", async (org, fakes, sql) => {
      const a = member("usr_a", "sf-carry");
      await org.feed(a, {}); // the actor migrates on its first use, which arms the carry
      const at = Date.parse("2026-10-01T00:00:00Z");
      const old = (id: string, origin: "slack" | "opc" | "api", slackThreadKey: string | null) =>
        transact(sql, at, (tx) => void tx.addSession({ id, owner: "usr_a", origin: { type: origin, client: null, slack: null }, slackThreadKey, machine: "sf-carry", createdBy: "user:usr_a", summary: emptySummary({}, null), createdAt: at, writers: "members" }));
      old("cs_0000000000000206", "slack", "T1:C1:9.9");
      old("cs_0000000000000207", "opc", null);
      old("cs_0000000000000208", "api", null);
      expect(sql.exec("SELECT purpose FROM _alarm WHERE purpose = 'surfaceCarry'")).toEqual([{ purpose: "surfaceCarry" }]);
      await org.alarm();
      expect(sql.exec("SELECT purpose FROM _alarm WHERE purpose = 'surfaceCarry'")).toEqual([]);
      expect(kinds(await sessionOf(org, a, "cs_0000000000000206"))).toEqual(["slack", "app"]);
      expect(kinds(await sessionOf(org, a, "cs_0000000000000207"))).toEqual(["opc", "app"]);
      // An `api` origin names no key: its row comes when the key next writes.
      const api = await sessionOf(org, a, "cs_0000000000000208");
      expect(kinds(api)).toEqual(["app"]);
      expect(api.surfaces![0]!.since).toBe("2026-10-01T00:00:00.000Z");
      await org.drain();
      expect(fakes.calls.filter((c) => c[0] === "Computer.changed")).toEqual([["Computer.changed", "org"]]);
      const host = await org.forHost("sf-carry");
      expect(host.sessions.find((s) => s.sessionId === "cs_0000000000000206")?.surfaces.map((f) => f.kind)).toEqual(["slack", "app"]);
    });
  });

  it("carries in batches, re-arming itself, and gives no rows to a session removed while its ids were derived", async () => {
    await withActor("sf-carry-batch", async (org, _f, sql) => {
      const a = member("usr_a", "sf-carry-batch");
      await org.feed(a, {});
      const at = Date.parse("2026-10-01T00:00:00Z");
      const ids = ["cs_0000000000000221", "cs_0000000000000222", "cs_0000000000000223"] as const;
      for (const id of ids)
        transact(sql, at, (tx) => void tx.addSession({ id, owner: "usr_a", origin: { type: "app", client: null, slack: null }, machine: "sf-carry-batch", createdBy: "user:usr_a", summary: emptySummary({}, null), createdAt: at, writers: "members" }));
      const machines: string[] = [];
      const first = carry(sql, (m) => machines.push(m), 2);
      // Removed after the carry read it, before its transaction: what an awaited derivation lets happen.
      sql.exec("DELETE FROM session WHERE id = ?", ids[0]);
      expect(await first).toEqual({ carried: 1, more: true });
      expect(sql.exec("SELECT session_id FROM surface WHERE session_id = ?", ids[0])).toEqual([]);
      expect(await carry(sql, (m) => machines.push(m), 2)).toEqual({ carried: 1, more: false });
      expect(machines).toEqual(["sf-carry-batch", "sf-carry-batch"]);
      expect(kinds(await sessionOf(org, a, ids[1]))).toEqual(["app"]);
      expect(kinds(await sessionOf(org, a, ids[2]))).toEqual(["app"]);
    });
  });

  it("carries a session another row reached first, and gives an agent's thread no `opc` row from its inherited origin", async () => {
    await withActor("sf-carry-race", async (org, _f, sql) => {
      const a = member("usr_a", "sf-carry-race");
      await org.feed(a, {});
      const at = Date.parse("2026-10-01T00:00:00Z");
      const old = (id: string, origin: "slack" | "opc", slackThreadKey: string | null, createdBy: string) =>
        transact(sql, at, (tx) => void tx.addSession({ id, owner: "usr_a", origin: { type: origin, client: null, slack: null }, slackThreadKey, machine: "sf-carry-race", createdBy, summary: emptySummary({}, null), createdAt: at, writers: "members" }));
      old("cs_0000000000000211", "slack", "T1:C1:8.8", "user:usr_a");
      old("cs_0000000000000212", "opc", null, "agent:cs_0000000000000213");
      old("cs_0000000000000214", "opc", null, "user:usr_a");
      // The request that wakes Org after the deploy runs before the alarm: an API key's first message.
      await org.addSurface("cs_0000000000000211", { id: await surfaceIdFor("cs_0000000000000211", "api", "key_1"), kind: "api", link: { slack: null, client: "key_1" } });
      await org.alarm();
      expect(kinds(await sessionOf(org, a, "cs_0000000000000211"))).toEqual(["slack", "app", "api"]);
      expect(kinds(await sessionOf(org, a, "cs_0000000000000212"))).toEqual(["app"]);
      expect(kinds(await sessionOf(org, a, "cs_0000000000000214"))).toEqual(["opc", "app"]);
    });
  });

  it("derives ids of the documented form, one per session, kind and key", async () => {
    const sid = "cs_0000000000000215";
    const ids = [await surfaceIdFor(sid, "app"), await surfaceIdFor(sid, "opc"), await surfaceIdFor(sid, "slack", "T1:C1:1.1"), await surfaceIdFor(sid, "api", "key_1"), await surfaceIdFor("cs_0000000000000216", "app")];
    for (const id of ids) expect(id).toMatch(/^sf_[0-9a-hjkmnp-tv-z]{16}$/);
    expect(new Set(ids).size).toBe(ids.length);
    expect(await surfaceIdFor(sid, "app")).toBe(ids[0]);
  });

  it("reads a stored `dashboard` origin as `app`, and lists it under either name", async () => {
    await withActor("sf-x14", async (org, _f, sql) => {
      const a = member("usr_a", "sf-x14");
      await org.createSession(a, { id: "cs_0000000000000209" });
      await org.createSession({ ...a, via: "api" }, { id: "cs_0000000000000210" });
      sql.exec("UPDATE session SET origin = ? WHERE id = ?", JSON.stringify({ type: "dashboard", client: null, slack: null }), "cs_0000000000000209");
      expect((await sessionOf(org, a, "cs_0000000000000209")).origin.type).toBe("app");
      for (const origin of ["app", "dashboard"]) {
        const page = (await org.listSessions(a, { origin: [origin] })) as { sessions: { id: string }[] };
        expect(page.sessions.map((s) => s.id)).toEqual(["cs_0000000000000209"]);
      }
    });
  });
});
