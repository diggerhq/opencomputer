import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { type Principal } from "../src/auth/principal.js";
import type { MutateReply, Page } from "../src/actors/org/contract.js";
import { STEPS } from "../src/actors/org/schema.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { feed, mutate } from "../src/actors/org/feed.js";
import { pageOf } from "../src/actors/org/page.js";

/** A thread's page and its arrangement (design 026 4.3), on a real Durable Object's storage. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`page-${seq}-${Math.random()}`), async (_instance, state) => {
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
const TOP = sid(1);
const KID = sid(2);


let n = 0;
const send = (sql: Sql, p: Principal, name: string, args: Record<string, unknown>): MutateReply => {
  n += 1;
  return mutate(sql, Date.now() + n, p, { name, args }, `${n}`);
};
const set = (sql: Sql, p: Principal, s: string, items: unknown) => send(sql, p, "page.set", { sid: s, items });
const made = (page: Page | null) => Object.fromEntries(page!.sections.find((x) => x.name === "made")!.rows.map((r) => [r.title, r.visible]));
const refused = (r: MutateReply) => (r as { error?: unknown }).error ?? r;

/** TOP with KID under it, a result on each and a need on TOP; the ids of what was made. */
function seed(sql: Sql): { top: string; kid: string; need: string } {
  transact(sql, Date.now(), (tx) => {
    for (const [id, parent] of [[TOP, null], [KID, TOP]] as const)
      tx.addSession({ id, owner: "usr_a", origin: { type: "api", client: null, slack: null }, machine: "org_t", createdBy: "user:usr_a", summary: emptySummary({}, "First words"), parentSession: parent });
  });
  expect(send(sql, agent(TOP), "result.add", { sid: TOP, resultId: "res_0000000000000001", kind: "file", ref: "a.png", title: "top" })).not.toHaveProperty("error");
  expect(send(sql, agent(KID), "result.add", { sid: KID, resultId: "res_0000000000000002", kind: "file", ref: "b.png", title: "kid" })).not.toHaveProperty("error");
  expect(send(sql, agent(TOP), "thread.attention", { sid: TOP, what: "Which?" })).not.toHaveProperty("error");
  const id = (title: string) => sql.exec<{ id: string }>("SELECT id FROM result WHERE title = ?", title)[0]!.id;
  return { top: id("top"), kid: id("kid"), need: sql.exec<{ id: string }>("SELECT id FROM need")[0]!.id };
}

describe("a thread's page", () => {
  it("shows its own things and those under it; hiding one changes this page only, and undo brings it back", async () => {
    await withOrg((sql) => {
      const ids = seed(sql);
      expect(pageOf(sql, A, TOP)!.sections.map((s) => [s.name, s.rows.length])).toEqual([["needs", 1], ["threads", 1], ["made", 2]]);
      const { opId } = set(sql, agent(TOP), TOP, [{ id: ids.top, visible: false }, { id: ids.kid, visible: false }]) as { opId?: string };
      expect(made(pageOf(sql, A, TOP))).toEqual({ top: false, kid: false });
      expect(made(pageOf(sql, A, KID))).toEqual({ kid: true });
      const sent = JSON.stringify(feed(sql, Date.now(), A, { kinds: ["arrangement"] }));
      expect(sent).toContain(`"thing":"${ids.kid}","visible":false`);
      expect(send(sql, A, "undo", { opId })).not.toHaveProperty("error");
      expect(made(pageOf(sql, A, TOP))).toEqual({ top: true, kid: true });
    });
  });

  it("leaves what a person set, needs and threads as they are, and applies all of a call or none", async () => {
    await withOrg((sql) => {
      const ids = seed(sql);
      expect(set(sql, A, TOP, [{ id: ids.top, visible: false }])).not.toHaveProperty("error");
      expect(refused(set(sql, agent(TOP), TOP, [{ id: ids.top, visible: true }, { id: ids.kid, visible: false }]))).toMatchObject({ code: "refused", reason: "user_set", items: [ids.top] });
      expect(refused(set(sql, agent(TOP), TOP, [{ id: ids.need, visible: false }, { id: KID, visible: false }]))).toMatchObject({ reason: "always_visible", items: [ids.need, KID] });
      expect(refused(set(sql, agent(KID), KID, [{ id: ids.top, visible: false }]))).toMatchObject({ code: "not_found", items: [ids.top] });
      expect(refused(set(sql, agent(KID), TOP, [{ id: ids.kid, visible: false }]))).toMatchObject({ code: "not_found" });
      expect(refused(set(sql, A, TOP, [{ id: ids.top, visible: true, group: "x" }]))).toMatchObject({ code: "invalid_request" });
      expect(made(pageOf(sql, A, TOP))).toEqual({ top: false, kid: true });
      expect(sql.exec("SELECT id FROM op WHERE name = 'page.set'")).toHaveLength(1);
    });
  });

  it("takes the summary and the items in one call, and neither when one is refused", async () => {
    await withOrg((sql) => {
      const ids = seed(sql);
      const summary = () => sql.exec<{ page_summary: string | null }>("SELECT page_summary FROM session WHERE id = ?", TOP)[0]!.page_summary;
      const both = (p: Principal, text: string, id: string) => send(sql, p, "page.set", { sid: TOP, summary: text, items: [{ id, visible: false }] });
      expect(refused(both(agent(TOP), "Fixing it.", ids.need))).toMatchObject({ reason: "always_visible" });
      expect(refused(both(agent(TOP), "x".repeat(700), ids.top))).toMatchObject({ code: "refused" });
      // The summary is the agent's own words, never a person's.
      expect(refused(both(A, "Fixing it.", ids.top))).toMatchObject({ code: "not_found" });
      expect([summary(), made(pageOf(sql, A, TOP))]).toEqual([null, { top: true, kid: true }]);
      expect(both(agent(TOP), "Fixing it.", ids.top)).toHaveProperty("opId");
      expect([summary(), made(pageOf(sql, A, TOP))]).toEqual(["Fixing it.", { top: false, kid: true }]);
    });
  });

  it("forgets the place of a thing that is deleted", async () => {
    await withOrg((sql) => {
      const ids = seed(sql);
      set(sql, A, TOP, [{ id: ids.kid, visible: false }]);
      expect(send(sql, A, "thread.delete", { sid: KID })).not.toHaveProperty("error");
      expect(sql.exec("SELECT id FROM arrangement")).toEqual([]);
    });
  });
});
