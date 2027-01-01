import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { OrgExport } from "../src/actors/org/contract.js";
import { STEPS, completeFolded } from "../src/actors/org/schema.js";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf } from "../src/durable/sql.js";

/**
 * Work 174: an operator exports one organization's Org store, to rehearse the things migration on a
 * copy. It is behind the operator secret and it writes nothing.
 */

const ORIGIN = "https://managedagents.test";
const SECRET = "test-session-index-admin-secret";

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
const org = (name: string) => ORGS.getByName(name);
const inside = <T,>(name: string, fn: (instance: any, state: DurableObjectState) => T) =>
  runInDurableObject(org(name), fn as never) as Promise<T>;

function ask(account: string, init: { secret?: string | null; method?: string } = {}) {
  const secret = init.secret === undefined ? SECRET : init.secret;
  return SELF.fetch(`${ORIGIN}/internal/org/export?account_id=${account}`, {
    method: init.method ?? "GET",
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  });
}

/** Org's own tables and the migration count; none of the kit's other `_` tables. */
const own = (name: string) => name === "_migrations" || !(name.startsWith("_") || name.startsWith("sqlite_"));

describe("operator org export", () => {
  it("refuses without the operator secret, and anything but a GET", async () => {
    expect((await ask("org_export", { secret: null })).status).toBe(401);
    expect((await ask("org_export", { secret: "wrong" })).status).toBe(401);
    expect((await ask("org_export", { method: "POST" })).status).toBe(405);
    expect((await ask("org_export", { method: "DELETE" })).status).toBe(405);
    expect((await ask("no/such")).status).toBe(400);
    expect((await SELF.fetch(`${ORIGIN}/internal/org/export`, { headers: { authorization: `Bearer ${SECRET}` } })).status).toBe(400);
  });

  it("fails closed when the operator secret is unset", async () => {
    const worker = (await import("../src/edge/index.js")).default as unknown as {
      fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>;
    };
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    for (const authorization of ["Bearer ", "Bearer undefined", `Bearer ${SECRET}`]) {
      const response = await worker.fetch(
        new Request(`${ORIGIN}/internal/org/export?account_id=org_export`, { headers: { authorization } }),
        { ...(env as object), BLUE_SESSION_INDEX_ADMIN_SECRET: undefined },
        ctx,
      );
      expect(response.status).toBe(503);
      expect(((await response.json()) as { tables?: unknown }).tables).toBeUndefined();
    }
  });

  it("returns the statements and every row of the store, and writes nothing", async () => {
    const name = `org_export_${Date.now()}`;
    const read = () =>
      inside(name, (_i, state) => {
        const raw = state.storage.sql;
        const made = raw
          .exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid")
          .toArray()
          .filter((m) => own(m.name as string) && own(m.tbl_name as string)) as { type: string; name: string; sql: string }[];
        const tables: Record<string, unknown[]> = {};
        for (const m of made) if (m.type === "table") tables[m.name] = raw.exec(`SELECT * FROM "${m.name}"`).toArray();
        return { schema: made.map((m) => m.sql), tables, size: raw.databaseSize };
      });
    await inside(name, async (_i, state) => {
      const sql = sqlOf(state.storage);
      migrate(sql, STEPS);
      completeFolded(sql);
      sql.exec("UPDATE meta SET org = ?", name);
      // The migration's own alarms would fire between the two reads; the export arms none.
      sql.exec("DELETE FROM _alarm");
      // The kit's tables hold what must not leave: an owed call's body, an idempotency result.
      sql.exec("INSERT INTO _owed (grp, key, call, body, at) VALUES ('g', 'k', 'usage.created', '{\"secret\":\"owed-body\"}', 0)");
      sql.exec("INSERT INTO _idem (key, hash, result, expires) VALUES ('idem-key', 'h', '{\"secret\":\"idem-result\"}', 9999999999999)");
      await state.storage.deleteAlarm();
    });
    const before = await read();

    const response = await ask(name);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const dump = (await response.json()) as OrgExport;

    expect(Object.keys(dump).sort()).toEqual(["schema", "tables"]);
    expect(dump.schema).toEqual(before.schema);
    expect(dump.tables).toEqual(before.tables);
    expect(dump.schema.some((sql) => /^CREATE TABLE "?session"?/i.test(sql))).toBe(true);
    expect(Object.keys(dump.tables)).toEqual(expect.arrayContaining(["session", "meta", "op", "result", "proposal"]));
    expect(Object.keys(dump.tables).filter((n) => n.startsWith("_") || n.startsWith("sqlite_"))).toEqual(["_migrations"]);
    expect(dump.tables._migrations).toEqual([{ k: 1, applied: STEPS.length }]);
    expect(dump.schema.some((sql) => /_owed|_idem|_dead|_alarm|_cf_/.test(sql))).toBe(false);
    const text = JSON.stringify(dump);
    expect(text).not.toContain("owed-body");
    expect(text).not.toContain("idem-result");
    expect(dump.tables.meta).toHaveLength(1);
    expect((dump.tables.meta![0] as { org: string }).org).toBe(name);

    expect(await read()).toEqual(before);
    expect(await inside(name, (_i, state) => state.storage.getAlarm())).toBeNull();
  });

  it("loads into an empty store, which then migrates no further", async () => {
    const name = `org_export_load_${Date.now()}`;
    await inside(name, async (_i, state) => {
      const sql = sqlOf(state.storage);
      migrate(sql, STEPS);
      completeFolded(sql);
      sql.exec("DELETE FROM _alarm");
      await state.storage.deleteAlarm();
    });
    const dump = (await (await ask(name)).json()) as OrgExport;
    // What scripts/rehearse-things.ts does with a dump, on a fresh object's storage.
    const ran = await inside(`${name}_copy`, async (_i, state) => {
      const sql = sqlOf(state.storage);
      for (const statement of dump.schema) sql.exec(statement);
      for (const [table, rows] of Object.entries(dump.tables)) {
        for (const row of rows) {
          const keys = Object.keys(row);
          sql.exec(`INSERT INTO "${table}" (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...keys.map((k) => row[k]));
        }
      }
      let steps = 0;
      migrate(sql, STEPS.map((step) => (s) => ((steps += 1), step(s))));
      completeFolded(sql);
      await state.storage.deleteAlarm();
      return steps;
    });
    expect(ran).toBe(0);
  });

  it("fails whole, and says so, on a store past its ceiling", async () => {
    const name = `org_export_large_${Date.now()}`;
    await inside(name, async (_i, state) => {
      const sql = sqlOf(state.storage);
      migrate(sql, STEPS);
      completeFolded(sql);
      sql.exec("DELETE FROM _alarm");
      await state.storage.deleteAlarm();
    });
    const small = await inside(name, (instance) => instance.exportStore(200));
    expect(small).toEqual({ error: "too_large", limit: 200, table: expect.any(String) });
    expect(await inside(name, (instance) => instance.exportStore())).toHaveProperty("tables");
  });

  it("neither creates nor migrates an Org nobody has used", async () => {
    const name = `org_export_unused_${Date.now()}`;
    const response = await ask(name);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ schema: [], tables: {} });
    const tables = await inside(name, (_i, state) =>
      state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").toArray(),
    );
    expect(tables).toEqual([]);
  });

});

describe("operator org machines (work 224)", () => {
  const call = (query: string, init: { method?: string; secret?: string } = {}) =>
    SELF.fetch(`${ORIGIN}/internal/org/machines?${query}`, { method: init.method ?? "GET", headers: { authorization: `Bearer ${init.secret ?? SECRET}` } });

  it("is behind the operator secret, and turns the per-organization flag on and off", async () => {
    const name = `org_machines_${Date.now()}`;
    expect((await call(`account_id=${name}`, { secret: "wrong" })).status).toBe(401);
    expect((await call(`account_id=${name}`, { method: "DELETE" })).status).toBe(405);
    expect((await call("account_id=no/such")).status).toBe(400);
    expect((await call(`account_id=${name}&allowed=yes`, { method: "POST" })).status).toBe(400);
    expect(await (await call(`account_id=${name}`)).json()).toEqual({ machines: [{ id: name, n: 1, kind: "main", state: null }] });
    expect(await (await call(`account_id=${name}&allowed=1`, { method: "POST" })).json()).toMatchObject({ settings: { allowed: true, alwaysOn: 0, burst: 0 } });
    expect(await (await call(`account_id=${name}&allowed=0`, { method: "POST" })).json()).toMatchObject({ settings: { allowed: false } });
  });
});
