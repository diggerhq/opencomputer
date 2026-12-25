import { afterEach, describe, expect, it, vi } from "vitest";

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { appFact } from "../src/http/api/app-telemetry.js";
import { APP_MARKS, APP_MARKS_MAX } from "../src/telemetry/app-load.js";
import { APP_OPEN_KEYS, APP_OPEN_NUMBERS, APP_TURN_HOPS, APP_TURN_LAG_EDGES, APP_TURN_NUMBERS } from "../src/telemetry/app-turn.js";
import { routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import { matchApiRoute, scopeOf } from "../src/http/api/route-table.js";
import { CATALOG } from "../src/telemetry/catalog.js";
import { keyIdentity, memberIdentity } from "./fixtures/identity.js";

/** Work 150 piece 1: the app's hot path (design 022, 8.2) reaches Tinybird as `app.turn`, surface `app`. */

const SID = "cs_7f3a9k2m4q8r1t6v";
const OTHER = "cs_9z9z9z9z9z9z9z9z";
// Org answers for the caller's own session only.
const ORGS = { getByName: () => ({ getSession: async (_p: unknown, id: string) => (id === SID ? { ok: true, session: { id } } : { ok: false, error: "not_found" }) }) };
const ON = { TINYBIRD_API_URL: "https://tb.test", TINYBIRD_APPEND_TOKEN: "p.append", ORGS };
const member = memberIdentity("org_1", "user_01JABCDEFGHJKMNPQRSTVWXYZ0");
const fact = { name: "app.turn", data: { session_id: SID, turn_id: "tn_000000000001", first_sign_ms: 216, deltas: 2, lag_n: 2, lag_le_150: 2, stalls: 0, stall_max_ms: 0, hop_live_ms: -3 } };

function capture() {
  const lines: Record<string, any>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    for (const l of String(init.body).split("\n")) lines.push(JSON.parse(l));
    return new Response(null, { status: 202 });
  }));
  const pending: Promise<unknown>[] = [];
  return { lines, waitUntil: (p: Promise<unknown>) => void pending.push(p), settle: () => Promise.all(pending.splice(0)) };
}

const post = (body: unknown, identity = member, waitUntil?: (p: Promise<unknown>) => void) =>
  routeComputerApi(
    new Request("https://blue.test/v1/computer/telemetry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    ON as never, identity, "org_1", { computerApi: vi.fn() } as ComputerApiStub, "/telemetry", waitUntil,
  );

describe("POST /telemetry", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is a route of its own that reading sessions allows", () => {
    expect(matchApiRoute("POST", "/telemetry")).toEqual({ op: "telemetry" });
    expect(matchApiRoute("GET", "/telemetry")).toBeNull();
    expect(scopeOf("telemetry")).toBe("sessions:read");
  });

  it("emits one app.turn as the credential's organization and person, surface app", async () => {
    const c = capture();
    const res = await post(fact, member, c.waitUntil);
    expect(res.status).toBe(202);
    await c.settle();
    const turn = c.lines.find((l) => l.event_name === "app.turn")!;
    expect(turn).toMatchObject({ org_id: "org_1", surface: "app", person_id: member.ocPrincipal!.subject, conversation_id: SID, turn_id: "tn_000000000001", service_name: "gateway" });
    expect(JSON.parse(turn.data)).toEqual({ first_sign_ms: 216, deltas: 2, lag_n: 2, lag_le_150: 2, stalls: 0, stall_max_ms: 0, hop_live_ms: -3 });
  });

  it("refuses a fact off the table: another name, a wrong kind, a negative time", () => {
    expect(appFact({ ...fact, name: "cli.turn" })).toHaveProperty("error");
    expect(appFact({ ...fact, data: { ...fact.data, deltas: "2" } })).toHaveProperty("error");
    expect(appFact({ ...fact, data: { ...fact.data, first_text_ms: -1 } })).toHaveProperty("error");
    expect(appFact({ ...fact, data: { ...fact.data, session_id: "cs/../x" } })).toHaveProperty("error");
    expect(appFact({ name: "app.turn", data: { deltas: 1 } })).toHaveProperty("error");
  });

  it("bounds a count by 100,000 and a time by a day, so one made-up fact cannot set the window's percentiles", () => {
    expect(appFact({ ...fact, data: { ...fact.data, lag_le_25: 100_000, first_text_ms: 86_400_000 } })).not.toHaveProperty("error");
    expect(appFact({ ...fact, data: { ...fact.data, lag_le_25: 100_001 } })).toHaveProperty("error");
    expect(appFact({ ...fact, data: { ...fact.data, deltas: 86_400_000 } })).toHaveProperty("error");
    expect(appFact({ ...fact, data: { ...fact.data, first_text_ms: 86_400_001 } })).toHaveProperty("error");
  });

  it("drops a key it does not know, counted, and keeps the rest", () => {
    expect(appFact({ ...fact, data: { ...fact.data, text: "hello", newer_ms: 3 } })).toEqual({ name: "app.turn", data: { ...fact.data, dropped_keys: 2 } });
  });

  it("answers 400 to a refused fact, and 403 to a key without sessions:read", async () => {
    capture();
    expect((await post({ name: "app.turn", data: { nope: 1 } })).status).toBe(400);
    expect((await post(fact, keyIdentity("org_1", "user_01JABCDEFGHJKMNPQRSTVWXYZ0", ["sessions:write"]))).status).toBe(403);
  });

  it("answers 404 to a turn of a session the caller may not see, and emits nothing", async () => {
    const c = capture();
    expect((await post({ ...fact, data: { ...fact.data, session_id: OTHER } }, member, c.waitUntil)).status).toBe(404);
    await c.settle();
    expect(c.lines.find((l) => l.event_name === "app.turn")).toBeUndefined();
  });

  it("takes a negative lag as a count of its own, never a bucket", () => {
    expect(appFact({ ...fact, data: { ...fact.data, lag_neg: 3, deltas_hidden: 4 } })).toEqual({ name: "app.turn", data: { ...fact.data, lag_neg: 3, deltas_hidden: 4 } });
  });

  it("takes what the person waited and what came before the send", () => {
    const data = { ...fact.data, new_thread: 1, typing_ms: 8200, prepare_lead_ms: 8100, prepare_ms: 90, prepare_woke: 1, answer_ms: 3100, done_ms: 9000 };
    expect(appFact({ ...fact, data })).toEqual({ name: "app.turn", data });
  });

  it("emits one app.open per thread opened, with no turn", async () => {
    const c = capture();
    const data = { session_id: SID, shown_ms: 140, held: 1, page_load: 0, left: 0 };
    expect(Object.keys(data)).toEqual([...APP_OPEN_KEYS]);
    expect((await post({ name: "app.open", data }, member, c.waitUntil)).status).toBe(202);
    await c.settle();
    const open = c.lines.find((l) => l.event_name === "app.open")!;
    expect(open).toMatchObject({ org_id: "org_1", surface: "app", person_id: member.ocPrincipal!.subject, conversation_id: SID });
    expect(open.turn_id ?? "").toBe("");
    expect(JSON.parse(open.data)).toEqual({ shown_ms: 140, held: 1, page_load: 0, left: 0 });
    // Only its own keys: not a turn's, and nothing a person wrote.
    expect(appFact({ name: "app.open", data: { ...data, turn_id: "tn_000000000001", title: "x" } })).toEqual({ name: "app.open", data: { ...data, dropped_keys: 2 } });
    expect(appFact({ name: "app.open", data: { shown_ms: 1 } })).toHaveProperty("error");
  });

  const LOAD = "0b9f3a52-6c1d-4e7a-9f20-1a2b3c4d5e6f";
  const T = 1_792_000_000_000;
  const load = (marks: unknown, rest: object = { session_id: SID }) => ({ name: "app.load", data: { load_id: LOAD, marks, ...rest } });

  it("emits a page's load as one app.mark per moment, each with the page's own time", async () => {
    const c = capture();
    const marks = [{ mark: "navigated", on: "reload", at: T }, { mark: "painted", on: "list", at: T + 210.4 }, { mark: "answered", on: "script", at: T + 40, cached: 1 }];
    expect((await post(load(marks), member, c.waitUntil)).status).toBe(202);
    await c.settle();
    const sent = c.lines.filter((l) => l.event_name === "app.mark");
    expect(sent.map((l) => JSON.parse(l.data))).toEqual([
      { load_id: LOAD, mark: "navigated", on: "reload", at: T },
      { load_id: LOAD, mark: "painted", on: "list", at: T + 210 },
      { load_id: LOAD, mark: "answered", on: "script", at: T + 40, cached: 1 },
    ]);
    expect(sent[0]).toMatchObject({ org_id: "org_1", surface: "app", person_id: member.ocPrincipal!.subject, conversation_id: SID });
  });

  it("takes a load of no thread, and not one of a session the caller may not see", async () => {
    const c = capture();
    expect((await post(load([{ mark: "started", at: T }], {}), member, c.waitUntil)).status).toBe(202);
    await c.settle();
    expect(c.lines.find((l) => l.event_name === "app.mark")!.conversation_id ?? "").toBe("");
    expect((await post(load([{ mark: "started", at: T }], { session_id: OTHER }))).status).toBe(404);
  });

  it("drops a mark or word it does not know, counted, and refuses a malformed load", () => {
    const odd = [{ mark: "started", at: T, text: "hello" }, { mark: "painted", on: "secret title", at: T }, { mark: "constructor", at: T }, { mark: "hidden", on: "list", at: T }];
    expect(appFact(load(odd))).toEqual({ name: "app.load", data: { load_id: LOAD, session_id: SID, marks: [{ mark: "started", at: T }], dropped_keys: 3 } });
    for (const bad of [[], "x", [null], [{ mark: "started" }], [{ mark: "started", at: -1 }], [{ mark: "started", at: T, cached: 2 }], [{ mark: "started", at: T }, { mark: "hidden", at: T + 86_400_001 }], Array(APP_MARKS_MAX + 1).fill({ mark: "started", at: T })])
      expect(appFact(load(bad))).toHaveProperty("error");
    expect(appFact(load([{ mark: "started", at: T }], { load_id: "someone@example.com" }))).toHaveProperty("error");
  });

  it("keeps the page's words equal to the service's", () => {
    const page = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../web/src/lib/page-load.ts"), "utf8");
    const union = (name: string) => [...new RegExp(`export type ${name} =([^\\n]*)`).exec(page)![1]!.matchAll(/'(\w+)'/g)].map((m) => m[1]);
    expect(union("Wait")).toEqual(APP_MARKS.waiting);
    expect(union("Painted")).toEqual(APP_MARKS.painted);
  });

  it("keeps the catalog's keys equal to the table's", () => {
    expect(CATALOG["app.open"].data).toEqual([...APP_OPEN_NUMBERS, "dropped_keys"]);
    expect(CATALOG["app.turn"].data).toEqual([...APP_TURN_NUMBERS, ...APP_TURN_HOPS, "dropped_keys"]);
  });

  it("keeps the buckets equal to the edges, here and in the hot_path pipe", () => {
    const buckets = APP_TURN_NUMBERS.filter((k) => /^lag_(le|gt)_/.test(k));
    expect(buckets).toEqual([...APP_TURN_LAG_EDGES.map((e) => `lag_le_${e}`), `lag_gt_${APP_TURN_LAG_EDGES.at(-1)}`]);
    const pipe = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../computer/telemetry/tinybird/endpoints/hot_path.pipe"), "utf8");
    const edges = [...pipe.matchAll(/WITH \[([\d, ]+)\] AS edges/g)].map((m) => m[1]!.split(",").map(Number));
    expect(edges.length).toBeGreaterThan(0);
    for (const e of edges) expect(e).toEqual([...APP_TURN_LAG_EDGES]);
  });
});

describe("POST /prepare", () => {
  it("is a route of its own, for a caller who may start threads, with no body", async () => {
    expect(matchApiRoute("POST", "/prepare")).toEqual({ op: "prepare" });
    expect(matchApiRoute("GET", "/prepare")).toBeNull();
    expect(scopeOf("prepare")).toBe("sessions:write");
    const computerApi = vi.fn(async () => ({ status: 202, body: { computer: "up" } }));
    const ask = (identity = member) =>
      routeComputerApi(new Request("https://blue.test/v1/computer/prepare", { method: "POST" }), ON as never, identity, "org_1", { computerApi } as unknown as ComputerApiStub, "/prepare");
    expect((await ask()).status).toBe(202);
    expect(computerApi).toHaveBeenCalledWith("org_1", expect.anything(), { op: "prepare" });
    expect((await ask(keyIdentity("org_1", "user_01JABCDEFGHJKMNPQRSTVWXYZ0", ["sessions:read"]))).status).toBe(403);
    expect(computerApi).toHaveBeenCalledTimes(1);
  });
});
