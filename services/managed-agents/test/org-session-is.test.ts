import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { Principal } from "../src/auth/principal.js";
import { audienceOf } from "../src/actors/org/audience.js";
import { sessionRow } from "../src/actors/org/feed-rows.js";
import { runMutation } from "../src/actors/org/mutations/run.js";
import { readSession } from "../src/actors/org/records.js";
import { STEPS } from "../src/actors/org/schema.js";
import { isOfRole, notTrackAgentSql, roleOf, sessionIs, trackItRuns } from "../src/actors/org/session-is.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";

/** What a session is (work 171, 3.1): the one answer Org's call sites read, today from `session.role` and `track.agent_session`. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T): Promise<T> {
  return runInDurableObject(ORGS.getByName(`session-is-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, STEPS);
    sql.exec("UPDATE meta SET org = 'org_t'");
    try {
      return await fn(sql);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const A: Principal = {
  org: "org_t",
  admin: false,
  credential: { id: "c", expiresAt: null },
  subject: "usr_a",
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", "member:usr_a"],
};
const THREAD = "cs_0000000000000001";
const START = "cs_0000000000000002";
const AGENT = "cs_A000000000000001";
const TRACK = "trk_0000000000000001";

function seed(sql: Sql): void {
  transact(sql, Date.now(), (tx) => {
    for (const [id, role] of [[THREAD, null], [START, "start"]] as const) {
      const s = tx.addSession({ id, owner: "usr_a", origin: { type: "api", client: null, slack: null }, machine: "org_t", role, createdBy: "user:usr_a", summary: emptySummary({}, "First words") });
      tx.addPlace({ sessionId: id, placedBy: "user:usr_a", audience: s.audience });
    }
  });
  expect(transact(sql, Date.now(), (tx) => runMutation(tx, A, "track.create", { tid: TRACK, agentSessionId: AGENT, name: "Dock", sid: THREAD }))).toMatchObject({ ok: true });
}

describe("what a session is", () => {
  it("is a thread, a start session or a track's agent, with the track it runs", async () => {
    await withOrg((sql) => {
      seed(sql);
      const of = (id: string) => readSession(sql, id)!;
      expect([THREAD, START, AGENT].map((id) => sessionIs(sql, of(id)))).toEqual(["thread", "start", "track"]);
      expect(trackItRuns(sql, of(AGENT))).toMatchObject({ id: TRACK, agent_session: AGENT });
      expect(trackItRuns(sql, of(THREAD))).toBeNull();
      expect(trackItRuns(sql, of(START))).toBeNull();
      // The feed row's `role` is as stored.
      expect([THREAD, START, AGENT].map((id) => sessionRow(sql, of(id)).role)).toEqual([null, "start", "track"]);
      expect(sql.exec<{ id: string }>(`SELECT id FROM session WHERE ${notTrackAgentSql()} ORDER BY id`).map((r) => r.id)).toEqual([THREAD, START]);
      expect(sql.exec<{ id: string }>(`SELECT s.id FROM session s WHERE ${notTrackAgentSql("s")} ORDER BY s.id`).map((r) => r.id)).toEqual([THREAD, START]);
    });
  });

  it("reads a role as what it is, and back", () => {
    expect([null, "start", "track"].map((role) => isOfRole(role as "start" | "track" | null))).toEqual(["thread", "start", "track"]);
    expect((["thread", "start", "track"] as const).map(roleOf)).toEqual([null, "start", "track"]);
    const api = { type: "api", client: null, slack: null } as const;
    expect((["thread", "start", "track"] as const).map((is) => audienceOf("usr_a", api, is))).toEqual(["org", "member:usr_a", "member:usr_a"]);
    expect(audienceOf("usr_a", { type: "slack", client: null, slack: null }, "thread")).toBe("member:usr_a");
  });
});
