import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { mayRead, mayWrite, platformPrincipal, type Principal } from "../src/auth/principal.js";
import { runMutation } from "../src/actors/org/mutations/run.js";
import { STEPS } from "../src/actors/org/schema.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { accessOf } from "../src/actors/org/access.js";
import { listSessions } from "../src/actors/org/sessions.js";
import { readSession } from "../src/actors/org/records.js";
import { agentTies, reach, reachWhere, seesSession } from "../src/actors/org/who-may.js";

/** `reach` (work 171, 3.1): the one rule `seesSession`, `accessOf` and the list's filter read. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`reach-${seq}-${Math.random()}`), async (_instance, state) => {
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

const base = { org: "org_t", admin: false, credential: { id: "c", expiresAt: null } };
const member = (subject: string): Principal => ({
  ...base,
  subject,
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", `member:${subject}`],
});
const agent = (session: string): Principal => ({ ...base, subject: session, session, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] });

const A = member("usr_a");
const sid = (n: number) => `cs_${String(n).padStart(16, "0")}`;
const TRACK = "trk_0000000000000001";
const TRACK_AGENT = "cs_A000000000000001";

function seedThread(sql: Sql, id: string, owner: string, parent?: string): void {
  transact(sql, Date.now(), (tx) => {
    const s = tx.addSession({
      id,
      owner,
      origin: { type: "api", client: null, slack: null },
      machine: "org_t",
      role: null,
      createdBy: parent ? `agent:${parent}` : `user:${owner}`,
      summary: emptySummary({}, "First words"),
    });
    tx.addPlace({ sessionId: id, placedBy: parent ? `agent:${parent}` : `user:${owner}`, parentSession: parent ?? null, audience: s.audience });
  });
}

/**
 * usr_a's track with thread 1 and its agent; 2 started by 1; usr_b's 3 for the org, 4 for usr_b alone,
 * 5 shared with usr_a; 6 for the org, written by usr_b alone.
 */
function seed(sql: Sql): string[] {
  seedThread(sql, sid(1), "usr_a");
  expect(transact(sql, Date.now(), (tx) => runMutation(tx, A, "track.create", { tid: TRACK, agentSessionId: TRACK_AGENT, name: "Dock", sid: sid(1) }))).toMatchObject({ ok: true });
  seedThread(sql, sid(2), "usr_a", sid(1));
  for (const n of [3, 4, 5, 6]) seedThread(sql, sid(n), "usr_b");
  sql.exec("UPDATE session SET audience = 'member:usr_b', writers = ? WHERE id = ?", JSON.stringify(["user:usr_b"]), sid(4));
  sql.exec("UPDATE session SET audience = 'member:usr_b', writers = ? WHERE id = ?", JSON.stringify(["user:usr_b", "user:usr_a"]), sid(5));
  sql.exec("UPDATE session SET writers = ? WHERE id = ?", JSON.stringify(["user:usr_b"]), sid(6));
  return sql.exec<{ id: string }>("SELECT id FROM session ORDER BY id").map((r) => r.id);
}

const PRINCIPALS: [string, Principal][] = [
  ["usr_a", A],
  ["usr_b", member("usr_b")],
  ["usr_c", member("usr_c")],
  ["thread 1", agent(sid(1))],
  ["thread 2", agent(sid(2))],
  ["track agent", agent(TRACK_AGENT)],
  ["platform", platformPrincipal("org_t")],
];

describe("reach", () => {
  it("answers nothing, see or write from the rows", async () => {
    await withOrg((sql) => {
      seed(sql);
      const of = (p: Principal) => [1, 2, 3, 4, 5, 6].map((n) => reach(sql, p, sid(n)));
      expect(of(A)).toEqual(["write", "write", "write", "nothing", "write", "see"]);
      expect(of(member("usr_b"))).toEqual(["write", "write", "write", "write", "write", "write"]);
      expect(of(member("usr_c"))).toEqual(["write", "write", "write", "nothing", "nothing", "see"]);
      // An agent sees its own session, and writes to one it started and to its track's threads.
      expect(of(agent(sid(1)))).toEqual(["see", "write", "nothing", "nothing", "nothing", "nothing"]);
      expect(of(agent(sid(2)))).toEqual(["nothing", "see", "nothing", "nothing", "nothing", "nothing"]);
      expect(of(agent(TRACK_AGENT))).toEqual(["write", "nothing", "nothing", "nothing", "nothing", "nothing"]);
      expect(of(platformPrincipal("org_t"))).toEqual(["write", "write", "write", "write", "write", "write"]);
      // A thread writes to its track's agent; the session it started does not.
      expect(reach(sql, agent(sid(1)), TRACK_AGENT)).toBe("write");
      expect(reach(sql, agent(sid(2)), TRACK_AGENT)).toBe("nothing");
      expect(reach(sql, A, "cs_0000000000000099")).toBe("nothing");
      // By id or by the stored row, the same.
      expect(reach(sql, A, readSession(sql, sid(6))!)).toBe("see");
    });
  });

  it("names how each agent is tied to a session", async () => {
    await withOrg((sql) => {
      seed(sql);
      expect([...agentTies(sql, readSession(sql, sid(1))!)]).toEqual([[TRACK_AGENT, "track"]]);
      expect([...agentTies(sql, readSession(sql, sid(2))!)]).toEqual([[sid(1), "parent"]]);
      expect([...agentTies(sql, readSession(sql, TRACK_AGENT)!)]).toEqual([[sid(1), "thread"]]);
      expect([...agentTies(sql, readSession(sql, sid(3))!)]).toEqual([]);
    });
  });

  it("is what seesSession, the session's Access and the list answer", async () => {
    await withOrg((sql) => {
      const ids = seed(sql);
      for (const [name, p] of PRINCIPALS) {
        const reached: string[] = [];
        for (const id of ids) {
          const s = readSession(sql, id)!;
          const r = reach(sql, p, id);
          const access = accessOf(sql, id)!;
          expect(seesSession(sql, p, s), `${name} sees ${id}`).toBe(r !== "nothing");
          // SessionLog's copy over `Access`: it writes a message exactly when `reach` says write.
          expect(mayWrite(p, "message", access, id), `${name} writes ${id}`).toBe(r === "write");
          // It reads the log exactly when `reach` is not nothing; a thread writes to its track's agent without reading it.
          const writeOnly = p.kind === "agent" && agentTies(sql, s).get(p.session!) === "thread";
          expect(mayRead(p, access, id), `${name} reads ${id}`).toBe(r !== "nothing" && !writeOnly);
          if (r !== "nothing" && s.role !== "track") reached.push(id);
        }
        const listed = listSessions(sql, p, { owner: "anyone", archived: "all", limit: 100 });
        expect(listed.ok && listed.sessions.map((s) => s.id).sort(), `${name} lists`).toEqual(reached);
      }
    });
  });

  it("gives the list no filter for the platform, and one for everyone else", () => {
    expect(reachWhere(platformPrincipal("org_t"))).toBeNull();
    expect(reachWhere(A)).toEqual({ sql: expect.stringContaining("audience = 'org'"), args: ["usr_a", "user:usr_a"] });
    expect(reachWhere(agent(sid(1)))).toEqual({ sql: expect.stringContaining("parent_session"), args: [sid(1), sid(1), sid(1)] });
  });
});
