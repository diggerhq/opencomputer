import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { alarms, RECOVER_MS } from "../src/durable/alarms.js";
import { base64url } from "../src/encoding/base64url.js";
import { canonicalJson, hashOf } from "../src/encoding/canonical-json.js";
import { cursor } from "../src/durable/cursor.js";
import { type Emitter } from "../src/telemetry/log-emitter.js";
import { idem } from "../src/durable/idempotency.js";
import { migrate } from "../src/durable/migrations.js";
import { NotYet, owed, RetryAfter } from "../src/durable/outbox.js";
import { crockfordId } from "../src/ids/crockford.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";

/** The shared actor module (spec 36.7), on a real Durable Object's storage. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;

async function withSql<T>(name: string, fn: (sql: Sql, state: DurableObjectState) => Promise<T> | T): Promise<T> {
  return runInDurableObject(ORGS.getByName(name), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, []);
    return fn(sql, state);
  });
}

describe("migrate", () => {
  it("applies each step once, in order", async () => {
    await withSql("migrate", (sql) => {
      const steps = [(s: Sql) => void s.exec("CREATE TABLE a (x INTEGER)"), (s: Sql) => void s.exec("INSERT INTO a VALUES (1)")];
      migrate(sql, steps);
      migrate(sql, steps);
      migrate(sql, [...steps, (s: Sql) => void s.exec("INSERT INTO a VALUES (2)")]);
      expect(sql.exec("SELECT x FROM a ORDER BY x")).toEqual([{ x: 1 }, { x: 2 }]);
    });
  });
  it("rolls a failed step back and leaves it to apply", async () => {
    await withSql("migrate-fail", (sql) => {
      const bad = (s: Sql) => {
        s.exec("CREATE TABLE b (x INTEGER)");
        throw new Error("no");
      };
      expect(() => migrate(sql, [bad])).toThrow("no");
      migrate(sql, [(s: Sql) => void s.exec("CREATE TABLE b (x INTEGER)")]);
      expect(sql.exec("SELECT COUNT(*) AS c FROM b")).toEqual([{ c: 0 }]);
    });
  });
});

describe("alarms", () => {
  it("keeps the earlier time, arms the one alarm, and a purpose stays due until done", async () => {
    await withSql("alarms", async (sql, state) => {
      const t = Date.now() + 3_600_000;
      alarms.set(sql, "a", t + 5_000);
      alarms.set(sql, "a", t + 9_000);
      alarms.set(sql, "b", t + 7_000);
      expect(await state.storage.getAlarm()).toBe(t + 5_000);
      expect(alarms.due(sql, t + 6_000)).toEqual(["a"]);
      expect(await state.storage.getAlarm(), "earlier normal work comes before the claimed purpose's recovery deadline").toBe(t + 7_000);
      expect(alarms.due(sql, t + 6_000)).toEqual(["a"]);
      alarms.done(sql, "a", true, t + 6_000);
      expect(alarms.due(sql, t + 6_000)).toEqual([]);
      alarms.clear(sql, "b");
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
  it("a claimed purpose keeps the alarm: for earlier work first, then for its recovery deadline, which nothing else moves", async () => {
    await withSql("alarms-recovery", async (sql, state) => {
      const t = Date.now() + 3_600_000;
      alarms.set(sql, "a", t);
      alarms.set(sql, "near", t + 7_000);
      expect(alarms.due(sql, t + 1_000)).toEqual(["a"]);
      expect(await state.storage.getAlarm(), "earlier normal work").toBe(t + 7_000);
      alarms.clear(sql, "near");
      expect(await state.storage.getAlarm(), "no other traffic at all").toBe(t + 1_000 + RECOVER_MS);
      // Unrelated purposes set every five seconds for two minutes: the deadline stays where the claim put it.
      for (let k = 1; k <= 24; k += 1) {
        alarms.set(sql, `other${k}`, t + 3_600_000 + k);
        expect(await state.storage.getAlarm()).toBe(t + 1_000 + RECOVER_MS);
      }
      for (let k = 1; k <= 24; k += 1) alarms.clear(sql, `other${k}`);
      alarms.done(sql, "a", true, t + 2_000);
      expect(await state.storage.getAlarm(), "nothing claimed, nothing set: no timer").toBeNull();
    });
  });
  it("a new instance runs what the last one left claimed, with no wait for the deadline", async () => {
    await withSql("alarms-new-instance", async (sql, state) => {
      // Times an hour out, so the object's own alarm does not fire under the test.
      const t = Date.now() + 3_600_000;
      // As an instance lost mid-handler leaves it: claimed, no time of its own. The old module left no alarm either.
      sql.exec("INSERT INTO _alarm (purpose, at, firing) VALUES ('left', NULL, ?)", t);
      alarms.set(sql, "later", t + 3_600_000);
      await state.storage.deleteAlarm();
      const next = sqlOf(state.storage);
      alarms.recover(next, t + 5_000);
      expect(await state.storage.getAlarm()).toBe(t + 5_000);
      const ran: string[] = [];
      await alarms.run(next, t + 5_000, { left: () => void ran.push("left"), later: () => void ran.push("later") });
      expect(ran).toEqual(["left"]);
      expect(await state.storage.getAlarm()).toBe(t + 3_600_000);
      alarms.recover(next, t + 6_000);
      expect(await state.storage.getAlarm(), "nothing claimed: nothing armed by a new instance").toBe(t + 3_600_000);
    });
  });
  it("a purpose set again while its handler runs is run again beside it when that is due, and is done when the last of them returns", async () => {
    await withSql("alarms-live", async (sql, state) => {
      const t = Date.now() + 3_600_000;
      const release: (() => void)[] = [];
      const other: number[] = [];
      const handlers = {
        p: () => new Promise<void>((resolve) => void release.push(resolve)),
        q: () => void other.push(other.length),
      };
      alarms.set(sql, "p", t);
      const first = alarms.run(sql, t, handlers);
      expect(release.length).toBe(1);
      // Set again while it runs (an actor that does not await `run`): the alarm is for that time, not held by the handler.
      alarms.set(sql, "p", t + 2_000);
      alarms.set(sql, "q", t + 2_000);
      expect(await state.storage.getAlarm()).toBe(t + 2_000);
      const second = alarms.run(sql, t + 2_000, handlers);
      expect([release.length, other]).toEqual([2, [0]]);
      expect(await state.storage.getAlarm(), "claimed at the second start").toBe(t + 2_000 + RECOVER_MS);
      // Past the deadline with both running here: nothing is started, the deadline moves on from this wake.
      await alarms.run(sql, t + 2_000 + RECOVER_MS, handlers);
      expect(release.length).toBe(2);
      expect(await state.storage.getAlarm()).toBe(t + 2_000 + 2 * RECOVER_MS);
      // The first returns: the purpose is still claimed, for the second.
      release[0]!();
      await first;
      expect(sql.exec("SELECT purpose FROM _alarm WHERE firing IS NOT NULL")).toEqual([{ purpose: "p" }]);
      expect(await state.storage.getAlarm()).toBe(t + 2_000 + 2 * RECOVER_MS);
      release[1]!();
      await second;
      expect(sql.exec("SELECT purpose FROM _alarm")).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
  it("`sooner` moves a set purpose nearer, and arms nothing for one that is not set or is firing", async () => {
    await withSql("alarms-sooner", async (sql, state) => {
      const t = Date.now() + 3_600_000;
      alarms.sooner(sql, "a", t);
      expect(await state.storage.getAlarm()).toBeNull();
      alarms.set(sql, "a", t + 300_000);
      alarms.sooner(sql, "a", t + 310_000);
      expect(await state.storage.getAlarm()).toBe(t + 300_000);
      alarms.sooner(sql, "a", t + 10_000);
      expect(await state.storage.getAlarm()).toBe(t + 10_000);
      expect(alarms.due(sql, t + 10_000)).toEqual(["a"]);
      alarms.sooner(sql, "a", t + 20_000);
      expect(sql.exec("SELECT at FROM _alarm WHERE purpose = 'a'"), "its handler sets it again itself").toEqual([{ at: null }]);
      expect(await state.storage.getAlarm(), "claimed: the alarm waits for its recovery deadline").toBe(t + 10_000 + RECOVER_MS);
    });
  });
  it("runs each handler on its own; one that throws is due again", async () => {
    await withSql("alarms-run", async (sql) => {
      const far = Date.now() + 3_600_000;
      alarms.set(sql, "ok", 1);
      alarms.set(sql, "bad", 1);
      const ran: string[] = [];
      await alarms.run(sql, 10, {
        ok: () => {
          ran.push("ok");
          alarms.set(sql, "ok", far);
        },
        bad: () => {
          throw new Error("x");
        },
      });
      expect(ran).toEqual(["ok"]);
      expect(sql.exec<{ purpose: string; at: number }>("SELECT purpose, at FROM _alarm ORDER BY purpose").map((r) => [r.purpose, r.at === far])).toEqual([
        ["bad", false],
        ["ok", true],
      ]);
    });
  });
  it("waits longer each time a purpose fails, up to five minutes, and starts over once it has run", async () => {
    await withSql("alarms-back-off", async (sql) => {
      const wait = (ok: boolean) => {
        alarms.set(sql, "bad", 1);
        alarms.due(sql, 1);
        alarms.done(sql, "bad", ok, 0);
        return sql.exec<{ at: number }>("SELECT at FROM _alarm WHERE purpose = 'bad'")[0]?.at;
      };
      expect(Array.from({ length: 11 }, () => wait(false))).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300].map((s) => s * 1_000));
      expect([wait(true), wait(false)]).toEqual([undefined, 1_000]);
    });
  });
});

const quiet: Emitter = () => undefined;

describe("owed", () => {
  it("sends a group in order, stops it at a failure, and lets other groups through", async () => {
    await withSql("owed", async (sql) => {
      sql.transaction(() => {
        owed.add(sql, { group: "s1", call: "a", body: 1, at: 0 });
        owed.add(sql, { group: "s1", call: "b", body: 2, at: 0 });
        owed.add(sql, { group: "s2", call: "c", at: 0 });
      });
      const sent: string[] = [];
      let fail = true;
      const send = async (call: string) => {
        if (call === "a" && fail) throw new Error("down");
        sent.push(call);
      };
      await owed.run(sql, send, Date.now(), quiet);
      expect(sent).toEqual(["c"]);
      fail = false;
      await owed.run(sql, send, Date.now(), quiet);
      expect(sent).toEqual(["c"]); // backing off: 1 s
      await owed.run(sql, send, Date.now() + 1_500, quiet);
      expect(sent).toEqual(["c", "a", "b"]);
      expect(sql.exec("SELECT n FROM _owed")).toEqual([]);
    });
  });
  it("a key is a slot: replaced unsent, and sent again when replaced in flight", async () => {
    await withSql("owed-slot", async (sql) => {
      owed.add(sql, { group: "g", key: "summary", call: "s", body: 1, at: 0 });
      owed.add(sql, { group: "g", key: "summary", call: "s", body: 2, at: 0 });
      const sent: unknown[] = [];
      await owed.run(
        sql,
        async (_call, body) => {
          sent.push(body);
          if (body === 2) owed.add(sql, { group: "g", key: "summary", call: "s", body: 3, at: 0 });
        },
        Date.now(),
        quiet,
      );
      expect(sent).toEqual([2, 3]);
      expect(owed.has(sql, "summary")).toBe(false);
    });
  });
  it("a debounced call folds in what comes before it is due, and not once it is due or tried", async () => {
    await withSql("owed-debounce", async (sql) => {
      const later = Date.now() + 20_000;
      const merge = (to: number) => (pending: unknown) => ({ ...(pending as object), to });
      owed.debounce(sql, { group: "wake:a", call: "wake", body: { from: 1, to: 1 }, at: later }, merge(1));
      owed.debounce(sql, { group: "wake:a", call: "wake", body: { from: 2, to: 2 }, at: later + 5_000 }, merge(2));
      expect(sql.exec("SELECT body, at FROM _owed")).toEqual([{ body: JSON.stringify({ from: 1, to: 2 }), at: later }]);
      sql.exec("UPDATE _owed SET at = 0");
      owed.debounce(sql, { group: "wake:a", call: "wake", body: { from: 3, to: 3 }, at: later }, merge(3));
      expect(sql.exec("SELECT body FROM _owed ORDER BY n")).toEqual([{ body: JSON.stringify({ from: 1, to: 2 }) }, { body: JSON.stringify({ from: 3, to: 3 }) }]);
    });
  });
  it("a caller's schedule ends in the dead list", async () => {
    await withSql("owed-dead", async (sql) => {
      owed.add(sql, { group: "g", call: "hook", at: 0, schedule: [0] });
      const send = async () => {
        throw new Error("410");
      };
      await owed.run(sql, send, Date.now(), quiet);
      await owed.run(sql, send, Date.now() + 10, quiet);
      expect(owed.dead(sql)).toMatchObject([{ group: "g", call: "hook", tries: 2, lastError: "410" }]);
      expect(sql.exec("SELECT n FROM _owed")).toEqual([]);
    });
  });
  it("without a schedule, a day of tries ends in the dead list, reported, and its group moves on", async () => {
    await withSql("owed-default-dead", async (sql) => {
      owed.add(sql, { group: "g", call: "poison", at: 0 });
      owed.add(sql, { group: "g", call: "next", at: 0 });
      const sent: string[] = [];
      const send = async (call: string) => {
        if (call === "poison") throw new Error("never");
        sent.push(call);
      };
      const events: [string, Record<string, unknown> | undefined, string | undefined][] = [];
      const emit: Emitter = (event, fields, level) => void events.push([event, fields, level]);
      await owed.run(sql, send, Date.now(), emit);
      expect(sent).toEqual([]);
      // 1, 2, 5, 15 s, then every 60 s for 24 hours: the try before the last.
      sql.exec("UPDATE _owed SET tries = ?, at = 0 WHERE call = 'poison'", 4 + 24 * 60 - 2);
      await owed.run(sql, send, Date.now(), emit);
      expect(sent).toEqual([]);
      expect(owed.dead(sql)).toEqual([]);
      sql.exec("UPDATE _owed SET at = 0 WHERE call = 'poison'");
      await owed.run(sql, send, Date.now(), emit);
      expect(sent).toEqual(["next"]);
      expect(owed.dead(sql)).toMatchObject([{ group: "g", call: "poison", tries: 4 + 24 * 60, lastError: "never" }]);
      expect(events).toEqual([["owed.dead", { group: "g", call: "poison", tries: 4 + 24 * 60, error: "never" }, "error"]]);
      expect(sql.exec("SELECT n FROM _owed")).toEqual([]);
    });
  });
  it("one run per group: a held group holds no other, and a call during its run waits for the round it asked for", async () => {
    await withSql("owed-groups", async (sql) => {
      owed.add(sql, { group: "slow", key: "slow", call: "slow", at: 0 });
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const sent: string[] = [];
      const send = async (call: string) => {
        sent.push(call);
        if (call === "slow" && sent.filter((c) => c === "slow").length === 1) await held;
      };
      const first = owed.run(sql, send, Date.now(), quiet);
      owed.add(sql, { group: "fast", call: "fast", at: 0 });
      await owed.run(sql, send, Date.now(), quiet, "fast");
      expect(sent).toEqual(["slow", "fast"]);
      owed.add(sql, { group: "slow", key: "slow", call: "slow", at: 0 });
      const again = owed.run(sql, send, Date.now(), quiet, "slow");
      release();
      await Promise.all([first, again]);
      expect(sent).toEqual(["slow", "fast", "slow"]);
      expect(owed.groups(sql)).toEqual([]);
    });
  });
  it("a send that asks for a run before its first await is sent once, with one more round after it", async () => {
    await withSql("owed-reenter", async (sql) => {
      owed.add(sql, { group: "g", call: "first", at: 0 });
      const sent: string[] = [];
      let inner: Promise<void> | null = null;
      const send = async (call: string): Promise<void> => {
        sent.push(call);
        if (sent.length > 3) return; // a second sender of the same row would recurse without end
        if (call === "first") {
          // What a send does when it settles its own work at once: it owes the next call and asks for a run.
          owed.add(sql, { group: "g", call: "second", at: 0 });
          inner = owed.run(sql, send, Date.now(), quiet, "g");
        }
      };
      const outer = owed.run(sql, send, Date.now(), quiet, "g");
      expect(sent).toEqual(["first"]);
      await inner; // the run it asked for is the one under way: it ends after the round that sends what it owed
      expect(sent).toEqual(["first", "second"]);
      await outer;
      expect(owed.groups(sql)).toEqual([]);
    });
  });
  it("a send whose other group's send asks for a run of the first is sent once, also after its first await", async () => {
    await withSql("owed-reenter-nested", async (sql) => {
      owed.add(sql, { group: "a", call: "a1", at: 0 });
      const sent: string[] = [];
      const asked: Promise<void>[] = [];
      const send = async (call: string): Promise<void> => {
        sent.push(call);
        if (sent.length > 6) return; // a second sender of the same row would recurse without end
        if (call === "a1") {
          // Delayed: the run of `a` is well under way when its send reaches into another group.
          await new Promise((resolve) => setTimeout(resolve, 5));
          owed.add(sql, { group: "b", call: "b1", at: 0 });
          await owed.run(sql, send, Date.now(), quiet, "b");
        }
        if (call === "b1") {
          // And that group's send owes the first group a call and asks for its run, while `a1` is still in flight.
          owed.add(sql, { group: "a", call: "a2", at: 0 });
          asked.push(owed.run(sql, send, Date.now(), quiet, "a"));
        }
      };
      await owed.run(sql, send, Date.now(), quiet, "a");
      await Promise.all(asked);
      expect(sent).toEqual(["a1", "b1", "a2"]);
      expect(owed.groups(sql)).toEqual([]);
    });
  });
  it("a group made due mid-send still respects finite schedules and Retry-After", async () => {
    await withSql("owed-due-in-flight", async (sql) => {
      const before = Date.now();
      owed.add(sql, { group: "finite", call: "finite", schedule: [60_000] });
      owed.add(sql, { group: "limited", call: "limited", schedule: { every: 1_000 } });
      const send = async (call: string) => {
        owed.due(sql, call);
        if (call === "limited") throw new RetryAfter("limited", 60_000);
        throw new Error("failed");
      };
      await owed.run(sql, send, Date.now(), quiet);
      const rows = sql.exec<{ at: number }>("SELECT at FROM _owed");
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row.at).toBeGreaterThanOrEqual(before + 60_000);
    });
  });
  it("a call that waits for something costs no try, and has all of them when it fails", async () => {
    await withSql("owed-not-yet", async (sql) => {
      owed.add(sql, { group: "a", call: "a", at: 0, schedule: [0, 0] });
      const row = () => sql.exec<{ at: number; tries: number }>("SELECT at, tries FROM _owed")[0];
      let go = async (): Promise<void> => { throw new NotYet("waits", 60_000); };
      const run = () => owed.run(sql, () => go(), Date.now(), quiet);
      for (let i = 0; i < 5; i++) {
        const before = Date.now();
        owed.due(sql, "a");
        await run();
        expect(row()!.tries).toBe(0);
        expect(row()!.at).toBeGreaterThanOrEqual(before + 60_000);
      }
      // What it waits for came while it was being sent: it goes again at once.
      let sends = 0;
      go = async () => {
        if (++sends === 1) owed.due(sql, "a");
        throw new NotYet("waits", 60_000);
      };
      owed.due(sql, "a");
      await run();
      expect(sends).toBe(2);
      go = async () => { throw new Error("failed"); };
      owed.due(sql, "a");
      for (let i = 0; i < 3; i++) await run();
      expect(owed.dead(sql)).toMatchObject([{ call: "a", tries: 3, lastError: "failed" }]);
    });
  });
  it("due: a call that waited for an event goes now", async () => {
    await withSql("owed-due", async (sql) => {
      const later = Date.now() + 3_600_000;
      owed.add(sql, { group: "a", call: "a", at: later });
      owed.add(sql, { group: "b", call: "b", at: later });
      const sent: string[] = [];
      const send = async (call: string) => void sent.push(call);
      owed.due(sql, "a");
      await owed.run(sql, send, Date.now(), quiet);
      expect(sent).toEqual(["a"]);
      expect(owed.groups(sql)).toEqual(["b"]);
      owed.due(sql);
      await owed.run(sql, send, Date.now(), quiet);
      expect(sent).toEqual(["a", "b"]);
    });
  });
});

describe("idem", () => {
  it("answers the stored result, a conflict on another hash, and nothing once expired", async () => {
    await withSql("idem", async (sql) => {
      const hash = await hashOf({ b: 1, a: [2] });
      expect(hash).toBe(await hashOf({ a: [2], b: 1 }));
      expect(idem.get(sql, "k", hash)).toBeNull();
      idem.put(sql, "k", hash, { ok: true }, 60_000);
      expect(idem.get(sql, "k", hash)).toEqual({ result: { ok: true } });
      expect(idem.get(sql, "k", "other")).toEqual({ conflict: true });
      idem.put(sql, "old", hash, 1, -1);
      expect(idem.get(sql, "old", hash)).toBeNull();
    });
  });
});

describe("cursor", () => {
  it("round-trips each kind and refuses what it did not make", () => {
    expect(cursor.encode("e", [3, 41])).toBe("e1.3.41");
    expect(cursor.encode("f", [7])).toBe("f1.7");
    expect(cursor.encode("o", [0])).toBe("o1.0");
    expect(cursor.decode("e1.3.41")).toEqual({ kind: "e", parts: [3, 41] });
    const page = cursor.encode("p", ["threads", 12, "a.b"]);
    expect(cursor.decode(page)).toEqual({ kind: "p", parts: ["threads", 12, "a.b"] });
    expect(cursor.read("f", "e1.3.41")).toBeNull();
    for (const bad of ["", "e1.3", "e2.3.4", "f1.-1", "f1.01", "x1.1", "p1.!!", "41"]) expect(cursor.decode(bad)).toBeNull();
  });
  it("canonical JSON sorts keys and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: undefined, c: [1, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[1,{"y":2,"z":1}]},"b":1}');
  });
});

describe("base64url", () => {
  it("round-trips bytes of every padding length and UTF-8 text, unpadded", () => {
    for (let n = 0; n <= 6; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => 250 + i);
      const text = base64url.encode(bytes);
      expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(text.length).toBe(Math.ceil((n * 4) / 3));
      expect(base64url.decode(text)).toEqual(bytes);
    }
    expect(base64url.encode("é🙂 ?>")).toBe("w6nwn5mCID8-");
    expect(base64url.text("w6nwn5mCID8-")).toBe("é🙂 ?>");
    expect(base64url.encode(new Uint8Array([0xfb, 0xff]))).toBe("-_8");
  });
  it("is null for what is not base64url or not UTF-8", () => {
    for (const bad of ["a", "abcde", "ab=", "ab+/", "a b", "ab\n"]) expect(base64url.decode(bad)).toBeNull();
    expect(base64url.text(base64url.encode(new Uint8Array([0xff, 0xfe])))).toBeNull();
  });
});

describe("crockfordId", () => {
  it("is the prefix and lowercase Crockford base32 of the length asked for", () => {
    const ids = new Set(Array.from({ length: 200 }, () => crockfordId("op")));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^op_[0-9a-hjkmnp-tv-z]{16}$/);
    expect(crockfordId("req", 12)).toMatch(/^req_[0-9a-hjkmnp-tv-z]{12}$/);
  });
});
