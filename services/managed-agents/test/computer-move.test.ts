import { env, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { computerOf, moveStatusOf } from "../src/http/computer-objects.js";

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

  it("the rule first: a new organization starts under the rule's name, and one in use under its old name is served there until moved", async () => {
    // New: the first call makes the rule's object, which asks the old name; that one, made empty, freezes and never holds anything.
    const fresh = "org_rule_new";
    expect(await computerOf(env as never, fresh).operatorStatus(fresh)).toBeNull();
    expect(await computer(`machine:${fresh}`).moveStatus()).toMatchObject({ movedTo: null, arrivingFrom: null });
    expect(await computer(fresh).moveStatus()).toMatchObject({ movedTo: `machine:${fresh}` });
    expect(await failure(() => computer(fresh).changed("slack"))).toContain(`computer_moved:machine:${fresh}`);
    // Bound by its first act under the rule's name, it is the organization's, not `machine:<id>`'s.
    await computerOf(env as never, fresh).changed("slack");
    expect(await inside(`machine:${fresh}`, (instance) => instance.setting("accountId"))).toBe(fresh);
    expect(await inside(fresh, (instance) => instance.setting("accountId"))).toBeUndefined();

    // In use under the old name: the rule's object points back, and the old one goes on serving.
    const old = "org_rule_old";
    await seed(old, "idle");
    await computerOf(env as never, old).changed("slack");
    expect(await computer(`machine:${old}`).moveStatus()).toMatchObject({ movedTo: old, arrivingFrom: null });
    expect(await computer(old).moveStatus()).toMatchObject({ movedTo: null });
    expect(await failure(() => computer(`machine:${old}`).operatorStatus(old))).toContain(`computer_moved:${old}`);
    // A pointer is not an organization: built again, it still points back, and it copied nothing.
    expect(Object.values(await dump(`machine:${old}`)).every((rows) => rows === "[]")).toBe(true);

    // Moved, the same caller is served by the rule's object.
    const before = await dump(old);
    await arrive(old);
    expect(await dump(`machine:${old}`)).toEqual(before);
    await computerOf(env as never, old).changed("slack");
    expect(await computer(`machine:${old}`).moveStatus()).toMatchObject({ movedTo: null, arrival: { outcome: "live" } });
  });

  it("the rule first: a rule's object that exists with nothing stored about whose the organization is asks the old name, however it came to exist", async () => {
    // Made before the rule came first (a status read, a move refused or taken back): tables, no pointer, no arrival, no answer.
    const org = "org_rule_unmarked";
    await seed(org, "idle");
    await computer(`machine:${org}`).moveStatus();
    await inside(`machine:${org}`, async (_instance, state) => {
      state.storage.sql.exec("DELETE FROM _move");
      await state.storage.sync();
      state.abort("rebuilt");
    }).catch(() => undefined);
    expect(await computer(`machine:${org}`).moveStatus()).toMatchObject({ movedTo: org, arrivingFrom: null });
    await computerOf(env as never, org).changed("slack");
    expect(await inside(`machine:${org}`, (instance) => instance.setting("accountId"))).toBeUndefined();

    // A move refused as busy: built again, the rule's object points back, whatever the refusal left stored.
    const busy = "org_rule_refused";
    await seed(busy, "busy");
    expect(await failure(() => arrive(busy))).toContain("move: busy");
    await inside(`machine:${busy}`, async (_instance, state) => {
      await state.storage.sync();
      state.abort("rebuilt");
    }).catch(() => undefined);
    expect(await computer(`machine:${busy}`).moveStatus()).toMatchObject({ movedTo: busy, arrivingFrom: null });

    // Told once that the old name holds nothing, it does not ask again: the answer is stored.
    const fresh = "org_rule_settled";
    await computerOf(env as never, fresh).changed("slack");
    expect(await inside(`machine:${fresh}`, (_instance, state) => [...state.storage.sql.exec("SELECT value FROM _move WHERE key = 'settled'")].length)).toBe(1);
  });

  it("a turn dispatched after the move is numbered above the last one before it, though the clock reads earlier", async () => {
    const org = "org_move_dispatched";
    await seed(org, "idle");
    // The counter the thread writer orders turns by (session-drain.ts `dispatched`). The old object's clock ran ahead,
    // so only the copied counter, not the time, can put the next turn above the last.
    const dispatch = (name: string, now?: number) =>
      inside(name, (instance) => {
        if (now !== undefined) instance.api.now = () => now;
        return instance.api.threads.deps.dispatched("s1") as number;
      });
    const ahead = Date.now() + 3_600_000;
    const first = await dispatch(org, ahead);
    const last = await dispatch(org, ahead);
    expect(last).toBeGreaterThan(first);

    await arrive(org);
    const after = await dispatch(`machine:${org}`);
    expect(after).toBe(last + 1);
    expect(await dispatch(`machine:${org}`)).toBe(after + 1);
  });

  it("ignores a late platform alarm on the frozen source without consuming due work or rearming", async () => {
    const org = "org_move_late_alarm";
    await seed(org, "idle");
    await arrive(org);
    // Simulate a delivery even though the freeze requested cancellation.
    await inside(org, async (_, state) => {
      state.storage.sql.exec("UPDATE alarms SET at = 0 WHERE purpose = 'lifecycle'");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    const before = await dump(org);
    expect(await runDurableObjectAlarm(computer(org))).toBe(true);
    expect(await dump(org)).toEqual(before);
    expect(await inside(org, (_, state) => state.storage.getAlarm())).toBeNull();
    expect((await computer(org).moveStatus()).movedTo).toBe(`machine:${org}`);
  });

  it("a busy refusal leaves the empty destination forwarding, including after restart and another refusal", async () => {
    const org = "org_move_refused_restart";
    const target = `machine:${org}`;
    await seed(org, "busy");
    await computer(org).moveAsked(target);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await failure(() => arrive(org))).toContain("move: busy");
      await inside(target, async (_, state) => {
        await state.storage.sync();
        state.abort("restart after refusal");
      }).catch(() => undefined);
      expect((await moveStatusOf(env as never, org)).new).toMatchObject({
        movedTo: org, arrivingFrom: null, settled: false, arrival: null,
      });
      expect(await failure(() => computer(target).slackThreadRan("k1"))).toContain(`computer_moved:${org}`);
      expect(await computerOf(env as never, org).slackThreadRan("k1")).toBe(true);
      expect(await inside(target, (instance) => instance.setting("accountId"))).toBeUndefined();
    }
    await inside(org, (_, state) => { state.storage.sql.exec("UPDATE sessions SET status = 'idle'"); });
    await arrive(org);
    expect(await computer(target).slackThreadRan("k1")).toBe(true);
    expect((await computer(org).moveStatus()).movedTo).toBe(target);
  });

  it("refuses while a turn runs and points callers back to the serving object, unless forced", async () => {
    const org = "org_move_busy";
    await seed(org, "busy");
    expect(await failure(() => arrive(org))).toContain("move: busy");
    expect(await computer(org).moveStatus()).toMatchObject({ movedTo: null });
    expect(await computer(`machine:${org}`).moveStatus()).toMatchObject({ movedTo: org, arrivingFrom: null, arrival: null });
    expect(await failure(() => computer(`machine:${org}`).operatorStatus(org))).toContain(`computer_moved:${org}`);

    await arrive(org, true);
    expect((await computer(org).moveStatus()).movedTo).toBe(`machine:${org}`);
  });

  it("refuses a name that is not the object's other name, and an object already in use", async () => {
    await seed("org_move_a", "idle");
    await seed("org_move_b", "idle");
    expect(await failure(() => computer("org_move_b").moveArrive("org_move_a"))).toContain("move: ");
    // The rule first leaves no way to this any more (a new name made beside an old one in use points back); the refusal stays for whatever does.
    await inside("machine:org_move_a", (instance, state) => {
      state.storage.sql.exec("DELETE FROM _move WHERE key = 'movedTo'");
      state.storage.sql.exec("INSERT INTO _move (key, value) VALUES ('settled', '1')");
      instance.move.movedTo = null;
    });
    await seed("machine:org_move_a", "idle");
    expect(await failure(() => computer("machine:org_move_a").moveArrive("org_move_a"))).toContain("move: this object is in use");
    expect((await computer("org_move_a").moveStatus()).movedTo).toBeNull();
  });

  it("a caller's stub follows the move, a call and the host's upgrade alike, and waits out an arrival", async () => {
    const org = "org_move_follow";
    await seed(org, "idle");
    const stub = computerOf(env as never, org);
    expect(await stub.operatorStatus(org)).toBeNull();
    await arrive(org);
    // The stub made before the move, and one made after, both land on the new object.
    expect(await stub.operatorStatus(org)).toBeNull();
    const upgrade = await computerOf(env as never, org).fetch(`https://x/?organizationId=${org}`, { headers: { upgrade: "websocket" } });
    expect(upgrade.status).toBe(101);
    upgrade.webSocket!.accept();
    upgrade.webSocket!.close(1000, "done");

    // An object still arriving is waited for, not reported.
    const slow = "org_move_slow";
    await seed(slow, "idle");
    await inside(`machine:${slow}`, async (instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO _move (key, value) VALUES ('arrivingFrom', ?), ('attempt', '1')", slow);
      instance.move.arrivingFrom = slow;
    });
    await computer(slow).moveFreeze(`machine:${slow}`, 1).catch(() => undefined);
    const waiting = computerOf(env as never, slow).operatorStatus(slow);
    await arrive(slow);
    expect(await waiting).toBeNull();
  });

  it("a move taken back sends callers to the old object again, and can be asked for again", async () => {
    const org = "org_move_back";
    await seed(org, "idle");
    const before = await dump(org);
    await inside(`machine:${org}`, async (instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO _move (key, value) VALUES ('arrivingFrom', ?), ('attempt', '1')", org);
      instance.move.arrivingFrom = org;
    });
    await computer(org).moveFreeze(`machine:${org}`, 1).catch(() => undefined);
    await computer(`machine:${org}`).moveBack().catch(() => undefined);
    // Asked again after its own abort, the take-back has nothing left to do; and the asking it took back,
    // made again (a route's retry), does not move the organization after all.
    await computer(`machine:${org}`).moveBack();
    expect(await failure(() => computer(`machine:${org}`).moveArrive(org, false, true))).toContain("move: taken back");

    expect(await computer(org).moveStatus()).toMatchObject({ movedTo: null });
    expect(await computer(`machine:${org}`).moveStatus()).toMatchObject({ movedTo: org, arrivingFrom: null });
    expect(await failure(() => computer(`machine:${org}`).operatorStatus(org))).toContain(`computer_moved:${org}`);
    expect(await computerOf(env as never, org).operatorStatus(org)).toBeNull();

    await arrive(org);
    expect(await dump(`machine:${org}`)).toEqual(before);
    expect(await computerOf(env as never, org).operatorStatus(org)).toBeNull();
    expect(await computer(`machine:${org}`).moveStatus()).toMatchObject({ movedTo: null, arrival: { outcome: "live" } });
  });

  it("a copy still running when the move is taken back does not go live", async () => {
    const org = "org_move_race";
    await seed(org, "idle");
    await inside(`machine:${org}`, async (instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO _move (key, value) VALUES ('arrivingFrom', ?), ('attempt', '1')", org);
      instance.move.arrivingFrom = org;
      // What `moveBack` sets before it thaws the old object.
      instance.move.back = true;
    });
    expect(await failure(() => computer(`machine:${org}`).moveArrive(org))).toContain("move: taken back");
    expect(await computer(`machine:${org}`).moveStatus()).toMatchObject({ arrivingFrom: org, arrival: null });
  });

  it("a frozen object is emptied a week after its freeze, once the new one is live, and not before", async () => {
    const org = "org_move_empty";
    await seed(org, "idle");
    await arrive(org);
    const moved = await dump(`machine:${org}`);
    expect(await failure(() => computer(org).moveEmpty())).toContain("move: frozen 0 h ago");
    await inside(org, (_instance, state) => state.storage.sql.exec("UPDATE _move SET value = ? WHERE key = 'frozenAt'", String(Date.now() - 8 * 24 * 3_600_000)));
    expect(await computer(org).moveEmpty()).toBeGreaterThan(0);
    const left = await dump(org);
    expect(Object.values(left).every((rows) => rows === "[]")).toBe(true);
    // It still answers `moved`, the new object is untouched, and the freeze can no longer be taken back.
    expect(await failure(() => computer(org).operatorStatus(org))).toContain(`computer_moved:machine:${org}`);
    expect(await dump(`machine:${org}`)).toEqual(moved);
    expect(await failure(() => computer(org).moveThaw(1))).toContain("move: emptied");
  });

  it("what a person deletes after the move is not kept in the old object: its rows go at once, not after the week", async () => {
    const org = "org_move_forget";
    await seed(org, "idle");
    await inside(org, (_instance, state) => state.storage.sql.exec("INSERT INTO wire_keys (key_id, hash, member, scopes, kind) VALUES ('key_1', 'h', 'm', '[]', 'api')"));
    const before = await dump(org);
    await arrive(org);
    const emptied = async () => Object.values(await dump(org)).every((rows) => rows === "[]");
    // A call that deletes nothing, and the object's own housekeeping, leave the old rows: they are the spare copy for the week.
    expect(await computer(`machine:${org}`).operatorStatus(org)).toBeNull();
    await inside(`machine:${org}`, (instance) => instance.remove("dialMisses", "hostAwaitedAt"));
    expect(await dump(org)).toEqual(before);
    // A person revokes a key: the row that still held it in the old object goes with everything else there.
    await computer(`machine:${org}`).keysRevoke(org, "key_1");
    for (let tries = 0; tries < 50 && !(await emptied()); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await emptied()).toBe(true);
    expect((await computer(org).moveStatus()).emptiedAt).toBeGreaterThan(0);
    // The new object stops watching, and what it holds is whole but for the key.
    expect(await inside(`machine:${org}`, (_instance, state) => [...state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'trigger'")].length)).toBe(0);
    expect(JSON.parse((await dump(`machine:${org}`)).sessions!)).toHaveLength(1);
  });

  it("a secret replaced after the move empties the old object too: the value before it is not kept a week", async () => {
    const org = "org_move_rotate";
    await seed(org, "idle");
    const set = (name: string, value: string) => inside(name, (instance) => instance.secrets.put("org", org, "API_TOKEN", value, false, { id: "U1", name: "A", surface: "dashboard" }) as Promise<boolean>);
    await set(org, "first");
    const before = await dump(org);
    await arrive(org);
    const emptied = async () => Object.values(await dump(org)).every((rows) => rows === "[]");
    // A setting that is no credential changes, and a new secret is set: the old rows stay.
    await inside(`machine:${org}`, (instance) => instance.put("lastActivityAt", "5"));
    await inside(`machine:${org}`, (instance) => instance.secrets.put("org", org, "OTHER", "x", false, { id: "U1", name: "A", surface: "dashboard" }));
    await computer(`machine:${org}`).operatorStatus(org);
    expect(await dump(org)).toEqual(before);
    // The secret is rotated: the old object, which still held the first value, is emptied at once.
    expect(await set(`machine:${org}`, "second")).toBe(true);
    await computer(`machine:${org}`).operatorStatus(org);
    for (let tries = 0; tries < 50 && !(await emptied()); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await emptied()).toBe(true);
  });

  it("an interrupted move is finished or taken back by the arriving object's own alarm, with nobody asking", async () => {
    // A page that cannot be written: the copy fails after the freeze, and neither object serves.
    const breakPages = (org: string) => inside(`machine:${org}`, (_instance, state) => void state.storage.sql.exec("CREATE TRIGGER page_fails BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'page failed'); END"));
    const rebuilt = (name: string, fn?: (state: DurableObjectState) => void) =>
      inside(name, async (_instance, state) => {
        fn?.(state);
        await state.storage.sync();
        state.abort("rebuilt");
      }).catch(() => undefined);
    // Going live and pointing back both end the instance, the alarm's own call included: only those are let through.
    const alarm = (name: string) =>
      runDurableObjectAlarm(computer(name)).catch((error) => {
        if (!/computer arrived|move: taken back/.test(String(error))) throw error;
      });
    const interrupted = async (org: string) => {
      await seed(org, "idle");
      await breakPages(org);
      expect(await failure(() => arrive(org))).toContain("page failed");
      expect(await computer(org).moveStatus()).toMatchObject({ movedTo: `machine:${org}` });
      expect(await computer(`machine:${org}`).moveStatus()).toMatchObject({ arrivingFrom: org, arrival: null });
      // The watch was set when the move was asked for.
      expect(await inside(`machine:${org}`, (_instance, state) => state.storage.getAlarm())).not.toBeNull();
    };

    // The fault gone (the instance that copied died): the alarm asks for the move again, and it goes live.
    const resumed = "org_move_watch_resume";
    await interrupted(resumed);
    const before = await dump(resumed);
    await rebuilt(`machine:${resumed}`, (state) => void state.storage.sql.exec("DROP TRIGGER page_fails"));
    await alarm(`machine:${resumed}`);
    expect(await computer(`machine:${resumed}`).moveStatus()).toMatchObject({ movedTo: null, arrivingFrom: null, arrival: { outcome: "live" } });
    expect(await dump(`machine:${resumed}`)).toEqual(before);

    // The fault stays: two more tries, then the move is taken back and the old object serves again, whole.
    const back = "org_move_watch_back";
    await interrupted(back);
    const whole = await dump(back);
    for (let tries = 1; tries <= 2; tries++) {
      await alarm(`machine:${back}`);
      expect(await computer(`machine:${back}`).moveStatus()).toMatchObject({ arrivingFrom: back, arrival: null });
      expect(await computer(back).moveStatus()).toMatchObject({ movedTo: `machine:${back}` });
    }
    await alarm(`machine:${back}`);
    expect(await computer(`machine:${back}`).moveStatus()).toMatchObject({ movedTo: back, arrivingFrom: null });
    expect(await computer(back).moveStatus()).toMatchObject({ movedTo: null });
    expect(await dump(back)).toEqual(whole);
    expect(await computer(back).operatorStatus(back)).toBeNull();
    // Pointing back, its alarm has nothing left to do.
    await alarm(`machine:${back}`);
    expect(await computer(`machine:${back}`).moveStatus()).toMatchObject({ movedTo: back, arrivingFrom: null });

    // A take-back that was begun is finished, never turned into a resume: the old object may be in use again.
    const begun = "org_move_watch_begun";
    await interrupted(begun);
    await rebuilt(`machine:${begun}`, (state) => {
      state.storage.sql.exec("DROP TRIGGER page_fails");
      state.storage.sql.exec("INSERT INTO _move (key, value) VALUES ('takingBack', '1')");
    });
    await alarm(`machine:${begun}`);
    expect(await computer(`machine:${begun}`).moveStatus()).toMatchObject({ movedTo: begun, arrivingFrom: null, arrival: null });
    expect(await computer(begun).moveStatus()).toMatchObject({ movedTo: null });
  });

  it("an old copy that could not be emptied after a deletion is emptied by the alarm, with no further call", async () => {
    const org = "org_move_forget_retry";
    await seed(org, "idle");
    await inside(org, (_instance, state) => state.storage.sql.exec("INSERT INTO wire_keys (key_id, hash, member, scopes, kind) VALUES ('key_1', 'h', 'm', '[]', 'api')"));
    await arrive(org);
    // The old object cannot delete its rows for now.
    await inside(org, (_instance, state) => void state.storage.sql.exec("CREATE TRIGGER empty_fails BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'empty failed'); END"));
    const emptied = async () => Object.values(await dump(org)).every((rows) => rows === "[]");
    const retry = () => inside(`machine:${org}`, (_instance, state) => [...state.storage.sql.exec<{ at: number }>("SELECT at FROM alarms WHERE purpose = 'forget'")][0]?.at ?? null);
    await computer(`machine:${org}`).keysRevoke(org, "key_1");
    for (let tries = 0; tries < 50 && (await computer(org).moveStatus()).emptiedAt === null && tries < 10; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await emptied()).toBe(false);
    expect((await computer(org).moveStatus()).emptiedAt).toBeNull();
    // The retry is stored, and due in a minute.
    expect(await retry()).toBeGreaterThan(Date.now());
    // Still failing when the alarm tries: it is set again, later.
    await inside(`machine:${org}`, (_instance, state) => void state.storage.sql.exec("UPDATE alarms SET at = 0 WHERE purpose = 'forget'"));
    await runDurableObjectAlarm(computer(`machine:${org}`));
    expect(await emptied()).toBe(false);
    expect(await retry()).toBeGreaterThan(Date.now());
    // The fault gone, the alarm alone empties the old copy.
    await inside(org, (_instance, state) => void state.storage.sql.exec("DROP TRIGGER empty_fails"));
    await inside(`machine:${org}`, (_instance, state) => void state.storage.sql.exec("UPDATE alarms SET at = 0 WHERE purpose = 'forget'"));
    await runDurableObjectAlarm(computer(`machine:${org}`));
    for (let tries = 0; tries < 50 && !(await emptied()); tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await emptied()).toBe(true);
    expect(await retry()).toBeNull();
  });

  it("reading a move's status makes no object under the new name", async () => {
    const org = "org_move_read";
    await seed(org, "idle");
    const namespace = (env as unknown as { COMPUTERS: Namespace }).COMPUTERS;
    const made = async () => (await listDurableObjectIds(namespace)).some((id) => id.equals(namespace.idFromName(`machine:${org}`)));
    expect((await moveStatusOf(env as never, org)).new).toBe("absent");
    expect(await made()).toBe(false);
    // Asked for, the new name is read: here the move itself has not run, so it is there and neither arriving nor live.
    await computer(org).moveAsked(`machine:${org}`);
    expect(await moveStatusOf(env as never, org)).toMatchObject({ old: { asked: `machine:${org}` }, new: { arrivingFrom: null, arrival: null } });
    expect(await made()).toBe(true);
  });

  it("a freeze taken back puts the old object in use again", async () => {
    const org = "org_move_thaw";
    await seed(org, "idle");
    await computer(org).moveFreeze(`machine:${org}`, 1).catch(() => undefined);
    expect((await computer(org).moveStatus()).movedTo).toBe(`machine:${org}`);
    await computer(org).moveThaw(1).catch(() => undefined);
    expect((await computer(org).moveStatus()).movedTo).toBeNull();
    expect(await computer(org).operatorStatus(org)).toBeNull();

    // The freeze of an attempt taken back, landing after the thaw (or sent again), is refused: the two objects
    // cannot end up pointing at each other. The thaw that overtakes its own freeze counts as well.
    expect(await failure(() => computer(org).moveFreeze(`machine:${org}`, 1))).toContain("move: taken back");
    await computer(org).moveThaw(5);
    expect(await failure(() => computer(org).moveFreeze(`machine:${org}`, 5))).toContain("move: taken back");
    expect((await computer(org).moveStatus()).movedTo).toBeNull();
    // Asked for again, the move is a later attempt and goes through.
    await arrive(org);
    expect((await computer(org).moveStatus()).movedTo).toBe(`machine:${org}`);
  });
});

describe("interrupted moves", () => {
  it("a delayed thaw never unfreezes a newer attempt", async () => {
    const org = "org_move_old_thaw";
    await seed(org, "idle");
    await computer(org).moveThaw(5);
    await computer(org).moveFreeze(`machine:${org}`, 6).catch(() => undefined);
    await computer(org).moveThaw(5).catch(() => undefined);
    expect((await computer(org).moveStatus()).movedTo).toBe(`machine:${org}`);
  });

  it("restores the alarm when a freeze is taken back", async () => {
    const org = "org_move_alarm";
    await seed(org, "idle");
    await computer(org).moveFreeze(`machine:${org}`, 1).catch(() => undefined);
    await computer(org).moveThaw(1).catch(() => undefined);
    expect(await inside(org, (_, state) => state.storage.getAlarm())).not.toBeNull();
  });

  it("cannot take back an arrival committed in storage while the instance is still shutting down", async () => {
    const org = "org_move_commit";
    const target = `machine:${org}`;
    await seed(org, "idle");
    await computer(org).moveFreeze(target, 1).catch(() => undefined);
    await inside(target, (instance, state) => {
      state.storage.sql.exec("INSERT INTO _move (key, value) VALUES ('arrivedFrom', ?)", org);
      instance.move.arrivingFrom = org;
    });
    expect(await failure(() => computer(target).moveBack())).toContain("move: not arriving");
    expect((await computer(org).moveStatus()).movedTo).toBe(target);
  });

  it("taking back a partial copy clears copied rows even when it never moves again", async () => {
    const org = "org_move_partial";
    const target = `machine:${org}`;
    await seed(org, "idle");
    await computer(org).moveFreeze(target, 1).catch(() => undefined);
    await inside(target, (instance, state) => {
      state.storage.sql.exec("INSERT INTO _move (key, value) VALUES ('arrivingFrom', ?), ('attempt', '1')", org);
      state.storage.sql.exec("INSERT INTO settings (key, value) VALUES ('sample', 'copied')");
      instance.move.arrivingFrom = org;
    });
    await computer(target).moveBack().catch(() => undefined);
    await computer(target).moveBack();
    expect((await dump(target)).settings).not.toContain("copied");
    expect((await computer(org).moveStatus()).movedTo).toBeNull();
  });
});

describe("move recovery after a storage failure", () => {
  it("an interrupted cleanup can be retried without claiming the rows are already gone", async () => {
    const org = "org_move_empty_retry";
    await seed(org, "idle");
    await arrive(org);
    await inside(org, (_, state) => {
      state.storage.sql.exec("CREATE TRIGGER stop_cleanup BEFORE DELETE ON settings BEGIN SELECT RAISE(ABORT, 'stop cleanup'); END");
    });
    expect(await failure(() => computer(org).moveEmpty(true))).toContain("stop cleanup");
    expect((await computer(org).moveStatus()).emptiedAt).toBeNull();
    await inside(org, (_, state) => {
      state.storage.sql.exec("DROP TRIGGER stop_cleanup");
    });
    await computer(org).moveEmpty(true);
    expect(Object.values(await dump(org)).every((rows) => rows === "[]")).toBe(true);
  });

  it("an eviction during take-back leaves the destination unable to resume copying", async () => {
    const org = "org_move_back_eviction";
    const target = `machine:${org}`;
    await seed(org, "idle");
    await inside(target, async (_, state) => {
      state.storage.sql.exec("INSERT INTO _move (key, value) VALUES ('arrivingFrom', ?), ('takingBack', '1'), ('attempt', '1')", org);
      await state.storage.sync();
      state.abort("evicted");
    }).catch(() => undefined);
    expect(await failure(() => computer(target).moveArrive(org))).toContain("move: taken back");
    await computer(target).moveBack().catch(() => undefined);
    expect((await computer(target).moveStatus()).movedTo).toBe(org);
  });
});

describe("a turn at the freeze boundary", () => {
  it("waits out a dispatch and an active turn even before the host reports busy", async () => {
    const org = "org_move_dispatch";
    await seed(org, "idle");
    await inside(org, (_, state) => {
      state.storage.sql.exec("INSERT INTO _owed (grp, key, call, body, at) VALUES ('s1', 'drain:s1', 'drain', '{}', ?)", Date.now() + 30_000);
    });
    expect(await failure(() => arrive(org))).toContain("move: busy (dispatch)");
    await inside(org, (_, state) => {
      state.storage.sql.exec("DELETE FROM _owed WHERE key = 'drain:s1'");
      state.storage.sql.exec("UPDATE sessions SET active_turn_id = 'turn'");
    });
    expect(await failure(() => arrive(org))).toContain("move: busy");
    expect((await computer(org).moveStatus()).movedTo).toBeNull();
  });

  it("keeps the pending usage id and quantity through concurrent retries", async () => {
    const org = "org_move_usage";
    const target = `machine:${org}`;
    await seed(org, "idle");
    await inside(org, (instance) => {
      instance.billing.report("k1", "busy", 1000);
      instance.billing.report("k1", "idle", 5200);
    });
    const segments = await computer(org).runtimeSegments();
    expect(segments).toMatchObject([{ quantitySeconds: 5, deliveryStatus: "pending" }]);
    await Promise.allSettled([computer(target).moveArrive(org), computer(target).moveArrive(org)]);
    expect((await computer(target).moveArrive(org)).outcome).toBe("already");
    expect(await computerOf(env as never, org).runtimeSegments()).toEqual(segments);
    expect(await failure(() => computer(org).runtimeSegments())).toContain("computer_moved:");
  });
});

describe("a move sharing the Computer alarm", () => {
  it("preserves the earlier purpose and the next purge before either RPC can be interrupted", async () => {
    const org = "org_move_forget_interrupt";
    const target = `machine:${org}`;
    await seed(org, "idle");
    await inside(org, (_, state) => {
      state.storage.sql.exec("INSERT INTO wire_keys (key_id, hash, member, scopes, kind) VALUES ('example','h','m','[]','api')");
    });
    await arrive(org);
    const at = Date.now() + 20_000;
    // The key store has issued its deletion but is still waiting on an external service.
    const beforeReturn = await inside(target, async (instance, state) => {
      state.storage.sql.exec("UPDATE alarms SET at = ? WHERE purpose = 'lifecycle'", at);
      await state.storage.setAlarm(at);
      instance.moveForgetOld = async () => { throw new Error("old unavailable"); };
      instance.keys.deps.sql.exec("DELETE FROM wire_keys WHERE key_id = 'example'");
      return { wake: await state.storage.getAlarm(), retry: [...state.storage.sql.exec("SELECT at FROM alarms WHERE purpose = 'forget'")].length };
    });
    expect(beforeReturn).toEqual({ wake: at, retry: 1 });
    await inside(target, async (_, state) => {
      await state.storage.sync();
      state.abort("evicted");
    }).catch(() => undefined);
    const retry = await inside(target, async (instance, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE alarms SET at = 0 WHERE purpose = 'forget'");
      let calls = 0;
      let armed = false;
      instance.moveForgetOld = async () => {
        calls++;
        armed = [...sql.exec("SELECT 1 FROM alarms WHERE purpose = 'forget' AND at > ?", Date.now())].length === 1;
        throw new Error("old unavailable");
      };
      await instance.alarm();
      await state.storage.sync();
      return { calls, armed, wake: await state.storage.getAlarm() };
    });
    expect(retry).toEqual({ calls: 1, armed: true, wake: at });
  });

  it("a running copy survives a third look, but a begun take-back wins even with a pending page", async () => {
    const org = "org_move_slow_alive";
    const target = `machine:${org}`;
    await seed(org, "idle");
    await inside(target, (instance, state) => {
      state.storage.sql.exec("DELETE FROM _move WHERE key = 'movedTo'");
      state.storage.sql.exec("INSERT OR REPLACE INTO _move (key,value) VALUES ('arrivingFrom',?),('attempt','1'),('watched','2')", org);
      instance.move.movedTo = null;
      instance.move.arrivingFrom = org;
    });
    await computer(org).moveFreeze(target, 1).catch(() => undefined);
    await inside(target, async (instance, state) => {
      instance.copying = new Promise(() => {});
      await instance.alarm();
      expect([...state.storage.sql.exec("SELECT value FROM _move WHERE key = 'watched'")]).toEqual([{ value: "2" }]);
      expect(await state.storage.getAlarm()).not.toBeNull();
      instance.move.back = true;
      state.storage.sql.exec("INSERT INTO _move (key,value) VALUES ('takingBack','1')");
    });
    expect((await computer(org).moveStatus()).movedTo).toBe(target);
    await runDurableObjectAlarm(computer(target)).catch((error) => {
      if (!String(error).includes("move: taken back")) throw error;
    });
    expect((await computer(org).moveStatus()).movedTo).toBeNull();
    expect((await computer(target).moveStatus()).movedTo).toBe(org);
  });
});

describe("handoff while the machine is changing", () => {
  it("defers even a forced move between a pool claim and the host's acknowledgement", async () => {
    const org = "org_move_assign";
    await seed(org, "idle");
    await inside(org, (instance) => instance.put("assignPendingSince", String(Date.now())));
    expect(await failure(() => arrive(org, true))).toContain("move: busy (assignment)");
    expect((await computer(org).moveStatus()).movedTo).toBeNull();
  });

  it("cannot freeze after the alarm consumed a purpose but before it ran the rest", async () => {
    const org = "org_move_running_alarm";
    await seed(org, "idle");
    const error = await inside(org, async (instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT OR REPLACE INTO alarms (purpose, at) VALUES ('idle', 0)");
      let refusal = "";
      instance.idleCheck = async () => {
        refusal = await failure(() => instance.moveFreeze(`machine:${org}`, 1));
      };
      await instance.alarm();
      return refusal;
    });
    expect(error).toContain("move: busy (alarm)");
    await arrive(org);
  });

  it("binds an unbound Computer by the organization id after a move", async () => {
    const org = "org_move_first_act";
    await computer(org).moveStatus();
    await arrive(org);
    await computerOf(env as never, org).changed("slack");
    expect(await inside(`machine:${org}`, (instance) => instance.setting("accountId"))).toBe(org);
  });

  it("does not copy an empty old object over a new organization listed for the batch", async () => {
    const org = "org_move_born_here";
    const target = `machine:${org}`;
    await computer(target).moveStatus();
    await inside(target, (instance) => instance.put("kept", "yes"));
    expect((await arrive(org)).outcome).toBe("already");
    expect(await inside(target, (instance) => instance.setting("kept"))).toBe("yes");
    expect(await computer(target).moveStatus()).toMatchObject({ settled: true, arrival: null });
  });

  it("respects the new name's ownership even after rolling back the rule-first deploy", async () => {
    const org = "org_move_settled";
    const target = `machine:${org}`;
    await inside(target, (instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO _move (key, value) VALUES ('settled', '1')");
      instance.put("kept", "yes");
    });
    expect((await arrive(org)).outcome).toBe("already");
    expect(await inside(target, (instance) => instance.setting("kept"))).toBe("yes");
  });
});
