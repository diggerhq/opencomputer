// Sessions' cloud devices (src/http/api/devices.ts): the edge holds the Limrun key, creates and deletes
// instances labelled with the organization and session, and hands the agent only per-instance credentials.
// Limrun is a fetch fake.

import { afterEach, describe, expect, it, vi } from "vitest";

import { routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import { DEVICES_PER_ORG, HARD_TIMEOUT, INACTIVITY } from "../src/http/api/devices.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { agentIdentity, memberIdentity } from "./fixtures/identity.js";

const ORG = "org_1";
const SID = "cs_0123456789abcdef";
const agent = agentIdentity(ORG, SID, ["sessions:read"]);

interface Seen { method: string; url: string; body?: unknown; auth?: string | null }

type Inst = { metadata: { id: string; labels?: Record<string, string> }; status: Record<string, string> };
const inst = (id: string, labels: Record<string, string>, state = "ready"): Inst => ({
  metadata: { id, labels },
  status: { state, apiUrl: `https://${id}.lim/api`, token: `tok-${id}`, endpointWebSocketUrl: `wss://${id}.lim/ws`, streamToken: `stream-${id}` },
});
const mine = { "opencomputer-org": ORG, "opencomputer-session": SID };

/** Limrun: `running` answers the lists; creates return `ios_new` / `sandbox_new`. */
function limrun(running: Inst[] = [], builds: Inst[] = []) {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    seen.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get("authorization") });
    const u = new URL(url);
    if (u.host.endsWith(".lim")) return Response.json({ attached: true });
    const kind = u.pathname.split("/")[2]!;
    if (method === "GET" && u.pathname.split("/").length === 3) {
      const all = kind === "xcode_instances" || kind === "gradle_instances" ? builds : running.filter((i) => i.metadata.id.startsWith(kind.split("_")[0]!));
      return Response.json(all);
    }
    if (method === "GET") {
      const id = u.pathname.split("/")[3];
      const found = [...running, ...builds].find((i) => i.metadata.id === id);
      return found ? Response.json(found) : new Response("not found", { status: 404 });
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    const body = JSON.parse(String(init.body));
    const own = running.find((i) => kind.startsWith(i.metadata.id.split("_")[0]!) && i.metadata.labels?.["opencomputer-session"] === SID);
    if (own && kind !== "xcode_instances") return Response.json(own);
    return Response.json(inst(kind === "xcode_instances" ? "sandbox_new" : kind === "gradle_instances" ? "gradle_new" : `${kind.split("_")[0]}_new`, body.metadata.labels));
  }));
  return seen;
}

async function call(method: string, path: string, o: { body?: unknown; identity?: RequestIdentity; env?: Record<string, unknown> } = {}) {
  const url = new URL(`https://blue.test/v1/computer${path}`);
  const stub: ComputerApiStub = { computerApi: vi.fn() };
  const res = await routeComputerApi(
    new Request(url, { method, headers: { "content-type": "application/json" }, ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}) }),
    (o.env ?? { LIM_API_KEY: "lim_key" }) as never,
    o.identity ?? agent,
    ORG,
    stub,
    url.pathname.slice("/v1/computer".length),
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

afterEach(() => vi.unstubAllGlobals());

describe("POST /work/devices", () => {
  it("creates the device and its build sandbox with the key, labelled, attaches them, and answers only their own credentials", async () => {
    const seen = limrun();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const r = await call("POST", "/work/devices", { body: { platform: "ios" } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      id: "ios_new", platform: "ios", apiUrl: "https://ios_new.lim/api", token: "tok-ios_new",
      stream: { url: "wss://ios_new.lim/ws", token: "stream-ios_new" },
      build: { kind: "xcode", id: "sandbox_new", apiUrl: "https://sandbox_new.lim/api", token: "tok-sandbox_new", attached: true },
    });
    expect(JSON.stringify(r.body)).not.toContain("lim_key");
    const creates = seen.filter((s) => s.method === "POST" && s.url.startsWith("https://api.limrun.com"));
    expect(creates.map((c) => c.url).sort()).toEqual([
      "https://api.limrun.com/v1/ios_instances?reuseIfExists=true&wait=true",
      "https://api.limrun.com/v1/xcode_instances?reuseIfExists=true&wait=true",
    ]);
    for (const c of creates) {
      expect(c).toMatchObject({ auth: "Bearer lim_key", body: { metadata: { labels: mine }, spec: { inactivityTimeout: INACTIVITY, hardTimeout: HARD_TIMEOUT } } });
    }
    // Attached on the sandbox, with its own token and the device's pair: never the key.
    expect(seen.find((s) => s.url === "https://sandbox_new.lim/api/simulator")).toMatchObject({
      method: "POST", auth: "Bearer tok-sandbox_new", body: { apiUrl: "https://ios_new.lim/api", token: "tok-ios_new" },
    });
    expect(seen.find((s) => s.method === "GET")!.url).toBe("https://api.limrun.com/v1/ios_instances?labelSelector=opencomputer-org%3Dorg_1&limit=100");
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"event":"device.started"'));
  });

  it(`refuses a device past ${DEVICES_PER_ORG} running in the organization, but reuses this session's own`, async () => {
    const others = [inst("ios_a", { "opencomputer-org": ORG, "opencomputer-session": "cs_aaaaaaaaaaaaaaaa" }), inst("android_b", { "opencomputer-org": ORG, "opencomputer-session": "cs_bbbbbbbbbbbbbbbb" })];
    let seen = limrun(others);
    const r = await call("POST", "/work/devices", { body: { platform: "android" } });
    expect(r.status).toBe(429);
    expect(r.body.error).toMatchObject({ code: "device_limit", limit: DEVICES_PER_ORG, retryable: false, message: expect.stringContaining("stop one") });
    expect(seen.some((s) => s.method === "POST")).toBe(false);
    // An ended one does not count.
    seen = limrun([others[0]!, inst("android_b", others[1]!.metadata.labels!, "terminated")]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect((await call("POST", "/work/devices", { body: { platform: "android" } })).status).toBe(200);
    // This session's device of the platform is reused, so it is not one more.
    limrun([others[0]!, inst("ios_mine", mine)]);
    const reuse = await call("POST", "/work/devices", { body: { platform: "ios" } });
    expect(reuse).toMatchObject({ status: 200, body: { id: "ios_mine" } });
  });

  it("without a key: devices are off; only a session's agent may start one", async () => {
    const seen = limrun();
    const off = await call("POST", "/work/devices", { body: { platform: "ios" }, env: {} });
    expect(off.status).toBe(409);
    expect(off.body.error).toMatchObject({ code: "feature_unavailable", message: "Devices are not enabled on this server." });
    expect((await call("POST", "/work/devices", { body: { platform: "ios" }, identity: memberIdentity(ORG, "user_01JABCDEFGHJKMNPQRSTVWXYZ0") })).status).toBe(403);
    expect((await call("POST", "/work/devices", { body: { platform: "macos" } })).status).toBe(400);
    expect(seen).toEqual([]);
  });
});

describe("DELETE /work/devices/{id}", () => {
  it("deletes the session's device and its build sandbox", async () => {
    const seen = limrun([inst("ios_mine", mine)], [inst("sandbox_1", mine)]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const r = await call("DELETE", "/work/devices/ios_mine?platform=ios");
    expect(r).toEqual({ status: 200, body: { id: "ios_mine", stopped: true } });
    expect(seen.filter((s) => s.method === "DELETE").map((s) => s.url).sort()).toEqual([
      "https://api.limrun.com/v1/ios_instances/ios_mine",
      "https://api.limrun.com/v1/xcode_instances/sandbox_1",
    ]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"event":"device.stopped"'));
  });

  it("refuses a device of another session or organization, and a gone one is no error", async () => {
    const seen = limrun([
      inst("ios_other", { "opencomputer-org": ORG, "opencomputer-session": "cs_aaaaaaaaaaaaaaaa" }),
      inst("ios_foreign", { "opencomputer-org": "org_2", "opencomputer-session": SID }),
    ]);
    expect((await call("DELETE", "/work/devices/ios_other?platform=ios")).status).toBe(404);
    expect((await call("DELETE", "/work/devices/ios_foreign")).status).toBe(404);
    expect(seen.some((s) => s.method === "DELETE")).toBe(false);
    expect(await call("DELETE", "/work/devices/ios_gone")).toEqual({ status: 200, body: { id: "ios_gone", stopped: false } });
  });
});
