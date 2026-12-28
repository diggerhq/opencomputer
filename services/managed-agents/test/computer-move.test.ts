import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";

/**
 * Design 029, the move: a Computer's tables copied under the rule's name, the old object frozen.
 * A contract other code leans on (every caller follows `computer_moved:`), and the one place a
 * mistake loses an organization's state, so it has its own suite.
 */

type Namespace = DurableObjectNamespace<ComputerDurableObject>;
const computer = (name: string) => (env as unknown as { COMPUTERS: Namespace }).COMPUTERS.getByName(name);
const inside = <T,>(name: string, fn: (instance: any, state: DurableObjectState) => T) => runInDurableObject(computer(name), fn as never) as Promise<T>;

/** Every copied table's rows, as text. */
const dump = (name: string) =>
  inside(name, (_instance, state) => {
    const sql = state.storage.sql;
    const tables = [...sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name != '_move' AND (name NOT LIKE 'sqlite_%' OR name = 'sqlite_sequence') ORDER BY name")];
    return Object.fromEntries(tables.map((table) => [table.name, JSON.stringify([...sql.exec(`SELECT rowid, * FROM "${table.name}" ORDER BY rowid`)])]));
  });

async function seed(org: string, status: string) {
  await inside(org, (instance, state) => {
    const sql = state.storage.sql;
    instance.bind(org);
    sql.exec(
      "INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, status, created_at, updated_at) VALUES ('k1', 's1', 'T1', 'C1', '1.0', 'a title', ?, 1, 2)",
      status,
    );
    sql.exec("INSERT INTO alarms (purpose, at) VALUES ('lifecycle', ?)", Date.now() + 3_600_000);
    sql.exec("INSERT INTO _owed (grp, key, call, body, at) VALUES ('g', 'k', 'c', '{}', 0)");
    sql.exec("DELETE FROM _owed");
    sql.exec("INSERT INTO _owed (grp, key, call, body, at) VALUES ('g', 'k2', 'c', '{}', ?)", Date.now() + 3_600_000);
  });
  await inside(org, (_instance, state) => state.storage.setAlarm(Date.now() + 3_600_000));
  // Built again over the seeded rows, as any instance is after a deploy: what a constructor settles once is settled before the move.
  await inside(org, async (_instance, state) => {
    await state.storage.sync();
    state.abort("rebuilt");
  }).catch(() => undefined);
  await computer(org).moveStatus();
}

/** What a call fails with; an RPC promise is awaited here, not handed to `expect().rejects`. */
const failure = async (call: () => Promise<unknown>) => {
  try {
    await call();
  } catch (error) {
    return String(error);
  }
  return "";
};

/** The arrival aborts the new instance once live, so the call that asked fails; asked again, it answers. */
async function arrive(org: string, force = false) {
  const target = `machine:${org}`;
  try {
    return await computer(target).moveArrive(org, force);
  } catch (error) {
    if (String(error).includes("move: ")) throw error;
    return await computer(target).moveArrive(org, force);
  }
}

describe("moving a Computer under the rule's name", () => {
  it("copies every table, freezes the old object and leaves the new one in use", async () => {
    const org = "org_move_idle";
    await seed(org, "idle");
    const before = await dump(org);

    const arrival = await arrive(org);
    expect(arrival.rows).toBeGreaterThan(0);

    expect(await dump(`machine:${org}`)).toEqual(before);
    // An AUTOINCREMENT table goes on counting where the old one stopped.
    expect(JSON.parse(before.sqlite_sequence!).length).toBeGreaterThan(0);

    const old = await computer(org).moveStatus();
    expect(old.movedTo).toBe(`machine:${org}`);
    expect(await inside(org, (_instance, state) => state.storage.getAlarm())).toBeNull();
    expect(await failure(() => computer(org).operatorStatus(org))).toContain(`computer_moved:machine:${org}`);
    expect((await computer(org).fetch("https://x/?organizationId=" + org, { headers: { upgrade: "websocket" } })).status).toBe(409);

    const next = await computer(`machine:${org}`).moveStatus();
    expect(next).toMatchObject({ movedTo: null, arrivingFrom: null });
    expect(await inside(`machine:${org}`, (instance) => instance.setting("accountId"))).toBe(org);
    expect(await inside(`machine:${org}`, (_instance, state) => state.storage.getAlarm())).not.toBeNull();
    // Asked again, the move is done, not redone.
    expect((await computer(`machine:${org}`).moveArrive(org)).outcome).toBe("already");
  });

  it("refuses while a turn runs and leaves both objects as they were, unless forced", async () => {
    const org = "org_move_busy";
    await seed(org, "busy");
    expect(await failure(() => arrive(org))).toContain("move: busy");
    expect(await computer(org).moveStatus()).toMatchObject({ movedTo: null });
    expect(await computer(`machine:${org}`).moveStatus()).toMatchObject({ arrivingFrom: null, arrival: null });

    await arrive(org, true);
    expect((await computer(org).moveStatus()).movedTo).toBe(`machine:${org}`);
  });

  it("refuses a name that is not the object's other name, and an object already in use", async () => {
    await seed("org_move_a", "idle");
    await seed("org_move_b", "idle");
    expect(await failure(() => computer("org_move_b").moveArrive("org_move_a"))).toContain("move: ");
    await seed("machine:org_move_a", "idle");
    expect(await failure(() => computer("machine:org_move_a").moveArrive("org_move_a"))).toContain("move: this object is in use");
    expect((await computer("org_move_a").moveStatus()).movedTo).toBeNull();
  });

  it("a freeze taken back puts the old object in use again", async () => {
    const org = "org_move_thaw";
    await seed(org, "idle");
    await computer(org).moveFreeze(`machine:${org}`).catch(() => undefined);
    expect((await computer(org).moveStatus()).movedTo).toBe(`machine:${org}`);
    await computer(org).moveThaw().catch(() => undefined);
    expect((await computer(org).moveStatus()).movedTo).toBeNull();
    expect(await computer(org).operatorStatus(org)).toBeNull();
  });
});
