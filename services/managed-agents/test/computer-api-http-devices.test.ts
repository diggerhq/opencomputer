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
    if (method === "DELETE") {
      const at = running.findIndex((i) => i.metadata.id === u.pathname.split("/")[3]);
      if (at >= 0) running.splice(at, 1);
      return new Response(null, { status: 200 }); // what Limrun answers: 200, no body
    }
    const body = JSON.parse(String(init.body));
    const own = running.find((i) => kind.startsWith(i.metadata.id.split("_")[0]!) && i.metadata.labels?.["opencomputer-session"] === SID);
    if (own && kind !== "xcode_instances") return Response.json(own);
    return Response.json(inst(kind === "xcode_instances" ? "sandbox_new" : kind === "gradle_instances" ? "gradle_new" : `${kind.split("_")[0]}_new`, body.metadata.labels));
  }));
  return seen;
}

async function call(method: string, path: string, o: { body?: unknown; identity?: RequestIdentity; env?: Record<string, unknown>; waitUntil?: (p: Promise<unknown>) => void } = {}) {
  const url = new URL(`https://blue.test/v1/computer${path}`);
  const stub: ComputerApiStub = { computerApi: vi.fn() };
  const res = await routeComputerApi(
    new Request(url, { method, headers: { "content-type": "application/json" }, ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}) }),
    (o.env ?? { LIM_API_KEY: "lim_key" }) as never,
    o.identity ?? agent,
    ORG,
    stub,
    url.pathname.slice("/v1/computer".length),
    o.waitUntil,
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
      id: "ios_new", platform: "ios", model: "iphone", apiUrl: "https://ios_new.lim/api", token: "tok-ios_new",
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

  it("starts a macOS instance the same way, attached to the session's Xcode sandbox as its Mac", async () => {
    const seen = limrun([inst("ios_mine", mine)]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const r = await call("POST", "/work/devices", { body: { platform: "macos" } });
    expect(r).toMatchObject({ status: 200, body: {
      id: "macos_new", platform: "macos", apiUrl: "https://macos_new.lim/api", token: "tok-macos_new",
      stream: { url: "wss://macos_new.lim/ws", token: "stream-macos_new" },
      build: { kind: "xcode", id: "sandbox_new", attached: true },
    } });
    const creates = seen.filter((s) => s.method === "POST" && s.url.startsWith("https://api.limrun.com"));
    expect(creates.map((c) => c.url).sort()).toEqual([
      "https://api.limrun.com/v1/macos_instances?reuseIfExists=true&wait=true",
      "https://api.limrun.com/v1/xcode_instances?reuseIfExists=true&wait=true",
    ]);
    for (const c of creates) expect(c).toMatchObject({ body: { metadata: { labels: mine }, spec: { inactivityTimeout: INACTIVITY, hardTimeout: HARD_TIMEOUT } } });
    expect(seen.find((s) => s.url === "https://sandbox_new.lim/api/macos")).toMatchObject({
      method: "POST", auth: "Bearer tok-sandbox_new", body: { apiUrl: "https://macos_new.lim/api", token: "tok-macos_new" },
    });
    // Counted with the organization's other devices.
    expect(seen.some((s) => s.method === "GET" && s.url.startsWith("https://api.limrun.com/v1/macos_instances?labelSelector=opencomputer-org%3Dorg_1"))).toBe(true);
    limrun([inst("ios_a", { "opencomputer-org": ORG, "opencomputer-session": "cs_aaaaaaaaaaaaaaaa" }), inst("macos_b", { "opencomputer-org": ORG, "opencomputer-session": "cs_bbbbbbbbbbbbbbbb" })]);
    expect((await call("POST", "/work/devices", { body: { platform: "ios" } })).status).toBe(429);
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

  it("starts the iOS model and version asked for, labelled with them; another model replaces the session's iPhone", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let seen = limrun();
    const r = await call("POST", "/work/devices", { body: { platform: "ios", model: "ipad", osVersion: "27" } });
    expect(r).toMatchObject({ status: 200, body: { id: "ios_new", platform: "ios", model: "ipad", osVersion: "27", build: { kind: "xcode", attached: true } } });
    const device = seen.find((s) => s.method === "POST" && s.url.startsWith("https://api.limrun.com/v1/ios_instances"))!;
    expect(device.body).toMatchObject({
      metadata: { labels: { ...mine, "opencomputer-model": "ipad", "opencomputer-os": "27" } },
      spec: { model: "ipad", clues: [{ kind: "OSVersion", osVersion: "27" }], inactivityTimeout: INACTIVITY },
    });
    // The Xcode sandbox is the session's, whatever the model.
    expect(seen.find((s) => s.method === "POST" && s.url.startsWith("https://api.limrun.com/v1/xcode_instances"))!.body).toMatchObject({ metadata: { labels: mine } });
    expect(seen.find((s) => s.url === "https://api.limrun.com/v1/ios_instances/ios_mine")).toBeUndefined();

    // The session runs an iPhone: a watch replaces it, and the iPhone does not count against the limit.
    const other = inst("android_b", { "opencomputer-org": ORG, "opencomputer-session": "cs_bbbbbbbbbbbbbbbb" });
    seen = limrun([other, inst("ios_mine", { ...mine, "opencomputer-model": "iphone" })]);
    const w = await call("POST", "/work/devices", { body: { platform: "ios", model: "watch" } });
    expect(w).toMatchObject({ status: 200, body: { id: "ios_new", model: "watch" } });
    expect(w.body.osVersion).toBeUndefined();
    expect(seen.filter((s) => s.method === "DELETE").map((s) => s.url)).toEqual(["https://api.limrun.com/v1/ios_instances/ios_mine"]);
    expect(seen.find((s) => s.method === "POST" && s.url.startsWith("https://api.limrun.com/v1/ios_instances"))!.body).toMatchObject({
      metadata: { labels: { ...mine, "opencomputer-model": "watch" } }, spec: { model: "watch" },
    });

    // An unlabelled iPhone (started before models) is reused for the default model, by its own labels.
    seen = limrun([inst("ios_mine", mine)]);
    expect(await call("POST", "/work/devices", { body: { platform: "ios" } })).toMatchObject({ status: 200, body: { id: "ios_mine", model: "iphone" } });
    expect(seen.some((s) => s.method === "DELETE")).toBe(false);
    expect(seen.find((s) => s.method === "POST" && s.url.startsWith("https://api.limrun.com/v1/ios_instances"))!.body).toMatchObject({ metadata: { labels: mine }, spec: { model: "iphone" } });

    // A model only on iOS, and only one Limrun runs.
    seen = limrun();
    expect((await call("POST", "/work/devices", { body: { platform: "android", model: "ipad" } })).status).toBe(400);
    expect((await call("POST", "/work/devices", { body: { platform: "ios", model: "pixel" } })).status).toBe(400);
    expect((await call("POST", "/work/devices", { body: { platform: "ios", osVersion: "16" } })).status).toBe(400);
    expect(seen).toEqual([]);
  });

  it("without a key: devices are off; only a session's agent may start one", async () => {
    const seen = limrun();
    const off = await call("POST", "/work/devices", { body: { platform: "ios" }, env: {} });
    expect(off.status).toBe(409);
    expect(off.body.error).toMatchObject({ code: "feature_unavailable", message: "Devices are not enabled on this server." });
    expect((await call("POST", "/work/devices", { body: { platform: "ios" }, identity: memberIdentity(ORG, "user_01JABCDEFGHJKMNPQRSTVWXYZ0") })).status).toBe(403);
    expect((await call("POST", "/work/devices", { body: { platform: "windows" } })).status).toBe(400);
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

  it("a macOS instance: deletes it; the Xcode sandbox it shares with a running iPhone stays, detached from the Mac", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let seen = limrun([inst("macos_mine", mine), inst("ios_mine", mine)], [inst("sandbox_1", mine)]);
    expect(await call("DELETE", "/work/devices/macos_mine")).toEqual({ status: 200, body: { id: "macos_mine", stopped: true } });
    expect(seen.filter((s) => s.method === "DELETE").map((s) => s.url).sort()).toEqual([
      "https://api.limrun.com/v1/macos_instances/macos_mine",
      "https://sandbox_1.lim/api/macos",
    ]);
    expect(seen.find((s) => s.url === "https://sandbox_1.lim/api/macos")).toMatchObject({ auth: "Bearer tok-sandbox_1" });
    // Alone, its sandbox goes with it.
    seen = limrun([inst("macos_mine", mine)], [inst("sandbox_1", mine)]);
    await call("DELETE", "/work/devices/macos_mine?platform=macos");
    expect(seen.filter((s) => s.method === "DELETE").map((s) => s.url).sort()).toEqual([
      "https://api.limrun.com/v1/macos_instances/macos_mine",
      "https://api.limrun.com/v1/xcode_instances/sandbox_1",
    ]);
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

const member = memberIdentity(ORG, "user_01JABCDEFGHJKMNPQRSTVWXYZ0");
const RID = "res_0123456789abcdef";
const shown = { provider: "limrun", platform: "ios", state: "ready", startedAt: 1, app: { name: "Greeter" }, stream: { url: "wss://s", token: "stream" } };
const deviceRow = (ref = "ios_mine", meta: Record<string, unknown> = shown) => ({ kind: "result", id: RID, version: 1, sessionId: SID, type: "device", ref, title: "iPhone · Greeter", state: null, pull: null, meta });

/** Org: the result a person reads, the thread's rows, and the mutations it is asked for. */
function org(row: ReturnType<typeof deviceRow> | null = deviceRow()) {
  const o = {
    result: vi.fn(async () => row),
    thread: vi.fn(async () => ({ rows: row ? [{ kind: "session", id: SID, version: 1 }, row] : [] })),
    mutate: vi.fn(async () => ({ protocol: 1, version: 2 })),
  };
  return { o, env: { LIM_API_KEY: "lim_key", ORGS: { getByName: vi.fn(() => o) } } };
}
/** The mutation that marked the result ended, as the platform. */
const ended = (o: ReturnType<typeof org>["o"]) => o.mutate.mock.calls.map((c) => c as unknown[]).find((c) => (c[1] as { name: string }).name === "result.add");

describe("DELETE /work/devices", () => {
  it("deletes every device and build sandbox of the session, and marks its ready device results ended", async () => {
    const seen = limrun([inst("ios_mine", mine), inst("android_mine", mine), inst("macos_mine", mine), inst("ios_old", mine, "terminated")], [inst("sandbox_1", mine)]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { o, env } = org();
    const r = await call("DELETE", "/work/devices", { env });
    expect(r).toEqual({ status: 200, body: { stopped: ["ios_mine", "android_mine", "macos_mine"] } });
    // Listed by the session's labels only.
    for (const s of seen.filter((x) => x.method === "GET")) expect(s.url).toContain("labelSelector=opencomputer-org%3Dorg_1%2Copencomputer-session%3Dcs_0123456789abcdef");
    expect(seen.filter((s) => s.method === "DELETE").map((s) => s.url).sort()).toEqual([
      "https://api.limrun.com/v1/android_instances/android_mine",
      "https://api.limrun.com/v1/gradle_instances/sandbox_1",
      "https://api.limrun.com/v1/ios_instances/ios_mine",
      "https://api.limrun.com/v1/macos_instances/macos_mine",
      "https://api.limrun.com/v1/xcode_instances/sandbox_1",
    ]);
    const [p, m] = ended(o)!;
    expect(p).toMatchObject({ kind: "platform", org: ORG });
    expect(m).toMatchObject({ name: "result.add", args: { resultId: RID, sid: SID, kind: "device", ref: "ios_mine", title: "iPhone · Greeter", meta: { state: "ended", app: { name: "Greeter" }, endedAt: expect.any(Number) } } });
    expect((m as { args: { meta: object } }).args.meta).not.toHaveProperty("stream");
  });

  it("is only a session's agent's", async () => {
    const seen = limrun([inst("ios_mine", mine)]);
    expect((await call("DELETE", "/work/devices", { identity: member, env: org().env })).status).toBe(403);
    expect(seen).toEqual([]);
  });
});

describe("POST /work/results/{id}/stop", () => {
  it("a person stops the device a result they see shows, and the result is marked ended", async () => {
    const seen = limrun([inst("ios_mine", mine)], [inst("sandbox_1", mine)]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { o, env } = org();
    const r = await call("POST", `/work/results/${RID}/stop`, { identity: member, env });
    expect(r).toEqual({ status: 200, body: { id: "ios_mine", stopped: true } });
    expect(o.result).toHaveBeenCalledWith(expect.objectContaining({ kind: "member", org: ORG }), RID);
    expect(seen.filter((s) => s.method === "DELETE").map((s) => s.url).sort()).toEqual([
      "https://api.limrun.com/v1/ios_instances/ios_mine",
      "https://api.limrun.com/v1/xcode_instances/sandbox_1",
    ]);
    expect(ended(o)![1]).toMatchObject({ args: { resultId: RID, ref: "ios_mine", meta: { state: "ended" } } });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"by":"person"'));
  });

  it("refuses a result it cannot see, one not a device, an instance of another session, and an agent", async () => {
    const seen = limrun([inst("ios_other", { "opencomputer-org": ORG, "opencomputer-session": "cs_aaaaaaaaaaaaaaaa" })]);
    expect((await call("POST", `/work/results/${RID}/stop`, { identity: member, env: org(null).env })).status).toBe(404);
    expect((await call("POST", `/work/results/${RID}/stop`, { identity: member, env: org({ ...deviceRow(), type: "pr" }).env })).status).toBe(404);
    const other = org(deviceRow("ios_other"));
    expect((await call("POST", `/work/results/${RID}/stop`, { identity: member, env: other.env })).status).toBe(404);
    expect(other.o.mutate).not.toHaveBeenCalled();
    expect((await call("POST", `/work/results/${RID}/stop`, { env: org().env })).status).toBe(403);
    expect(seen.some((s) => s.method === "DELETE")).toBe(false);
  });

  it("a device already gone: the result is still marked ended", async () => {
    limrun();
    const { o, env } = org();
    expect(await call("POST", `/work/results/${RID}/stop`, { identity: member, env })).toEqual({ status: 200, body: { id: "ios_mine", stopped: false } });
    expect(ended(o)![1]).toMatchObject({ args: { meta: { state: "ended" } } });
  });
});

describe("a thread done or deleted", () => {
  it("stops the session's devices after the reply and marks their results ended", async () => {
    const seen = limrun([inst("ios_mine", mine)]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { o, env } = org();
    const later: Promise<unknown>[] = [];
    const r = await call("PUT", `/work/threads/${SID}/done`, { identity: member, env, body: {}, waitUntil: (p) => later.push(p) });
    expect(r.status).toBe(200);
    expect((o.mutate.mock.calls[0] as unknown[])[1]).toMatchObject({ name: "thread.done", args: { sid: SID } });
    await Promise.all(later);
    expect(seen.filter((s) => s.method === "DELETE").map((s) => s.url)).toEqual(["https://api.limrun.com/v1/ios_instances/ios_mine"]);
    expect(ended(o)![1]).toMatchObject({ args: { ref: "ios_mine", meta: { state: "ended" } } });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"by":"thread.done"'));
  });

  it("does nothing without devices on the server, and a refused done stops nothing", async () => {
    const seen = limrun([inst("ios_mine", mine)]);
    const later: Promise<unknown>[] = [];
    const { o, env } = org();
    await call("PUT", `/work/threads/${SID}/done`, { identity: member, env: { ORGS: env.ORGS }, body: {}, waitUntil: (p) => later.push(p) });
    o.mutate.mockResolvedValueOnce({ error: { code: "not_found" } } as never);
    expect((await call("PUT", `/work/threads/${SID}/done`, { identity: member, env, body: {}, waitUntil: (p) => later.push(p) })).status).toBe(404);
    await Promise.all(later);
    expect(seen).toEqual([]);
  });
});
