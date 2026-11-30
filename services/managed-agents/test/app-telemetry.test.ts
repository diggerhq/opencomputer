import { afterEach, describe, expect, it, vi } from "vitest";

import { APP_TURN_HOPS, APP_TURN_NUMBERS, appTurnData } from "../src/http/api/app-telemetry.js";
import { routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import { matchApiRoute, scopeOf } from "../src/http/api/route-table.js";
import { CATALOG } from "../src/telemetry/catalog.js";
import { keyIdentity, memberIdentity } from "./fixtures/identity.js";

/** Work 150 piece 1: the app's hot path (design 022, 8.2) reaches Tinybird as `app.turn`, surface `app`. */

const SID = "cs_7f3a9k2m4q8r1t6v";
const ON = { TINYBIRD_API_URL: "https://tb.test", TINYBIRD_APPEND_TOKEN: "p.append" };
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

  it("refuses a fact off the table: another name, an unknown key, a wrong kind, a negative time", () => {
    expect(appTurnData({ ...fact, name: "cli.turn" })).toHaveProperty("error");
    expect(appTurnData({ ...fact, data: { ...fact.data, text: "hello" } })).toHaveProperty("error");
    expect(appTurnData({ ...fact, data: { ...fact.data, deltas: "2" } })).toHaveProperty("error");
    expect(appTurnData({ ...fact, data: { ...fact.data, first_text_ms: -1 } })).toHaveProperty("error");
    expect(appTurnData({ ...fact, data: { ...fact.data, session_id: "cs/../x" } })).toHaveProperty("error");
    expect(appTurnData({ name: "app.turn", data: { deltas: 1 } })).toHaveProperty("error");
  });

  it("answers 400 to a refused fact, and 403 to a key without sessions:read", async () => {
    capture();
    expect((await post({ name: "app.turn", data: { nope: 1 } })).status).toBe(400);
    expect((await post(fact, keyIdentity("org_1", "user_01JABCDEFGHJKMNPQRSTVWXYZ0", ["sessions:write"]))).status).toBe(403);
  });

  it("keeps the catalog's keys equal to the table's", () => {
    expect(CATALOG["app.turn"].data).toEqual([...APP_TURN_NUMBERS, ...APP_TURN_HOPS]);
  });
});
