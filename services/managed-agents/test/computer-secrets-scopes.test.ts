import { describe, expect, it, vi } from "vitest";

import { routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import { apiScopes } from "../src/auth/scopes.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { agentIdentity, keyIdentity, memberIdentity } from "./fixtures/identity.js";

/** Work 095 step 1: only people set secrets. A wildcard key lacks `secrets:write`; a session's key is refused. */

describe("apiScopes", () => {
  it("a wildcard or legacy key gets every scope but secrets:write", () => {
    for (const raw of [undefined, [], ["*"], ["sandbox:*"]]) {
      expect(apiScopes(raw)).toEqual(["sessions:read", "sessions:write", "asks:answer", "terminals"]);
    }
  });

  it("secrets:write only when the key names it", () => {
    expect(apiScopes(["sessions:read", "secrets:write"])).toEqual(["sessions:read", "secrets:write"]);
    expect(apiScopes(["sandbox:*", "secrets:write"])).toContain("secrets:write");
    expect(apiScopes(["sessions:read"])).toEqual(["sessions:read"]);
  });
});

describe("secrets routes", () => {
  const SID = "cs_7f3a9k2m4q8r1t6v";
  /** Org, which judges who may see a session, and whom it acts as: it has SID only, a person's. */
  const env = {
    ORGS: {
      getByName: () => ({
        getSession: async (_p: unknown, id: string) => (id === SID ? { ok: true, session: { id } } : { ok: false, error: "not_found" }),
        subjectOf: async (id: string) => ({ kind: id === SID ? "owner" : "none" }),
      }),
    },
  } as never;
  const person = memberIdentity("org_1", "user_1");
  const put = () => new Request(`https://blue.test/v1/computer/sessions/${SID}/secrets/API_KEY`, { method: "PUT", body: "{}" });
  const route = (identity: RequestIdentity, request = put()) => {
    const stub: ComputerApiStub = { computerApi: vi.fn(async () => ({ status: 204 })) };
    return routeComputerApi(request, env, identity, "org_1", stub, new URL(request.url).pathname.slice("/v1/computer".length));
  };
  const code = async (res: Response) => ((await res.json()) as { error: { reason?: string; code: string } }).error;

  it("refuses a session's key whatever scopes it names", async () => {
    const session = agentIdentity("org_1", "cs_1", ["secrets:write"]);
    const res = await route(session);
    expect(res.status).toBe(403);
    expect(await code(res)).toMatchObject({ reason: "computer_principal" });
    const list = await route(session, new Request("https://blue.test/v1/computer/secrets"));
    expect(await code(list)).toMatchObject({ reason: "computer_principal" });
  });

  it("refuses a wildcard key, lets a named one and the dashboard through", async () => {
    const wildcard = await route(keyIdentity("org_1", "user_1", ["sandbox:*"]));
    expect(wildcard.status).toBe(403);
    expect(await code(wildcard)).toMatchObject({ reason: "missing_scope", scope: "secrets:write" });
    expect((await route(keyIdentity("org_1", "user_1", ["secrets:write"]))).status).toBe(204);
    expect((await route(person)).status).toBe(204);
  });

  it("routes session writes with the session id and validates names", async () => {
    const seen: unknown[] = [];
    const stub: ComputerApiStub = { computerApi: vi.fn(async (_a, _c, op) => (seen.push(op), { status: 204 })) };
    const go = (name: string, sessionId = SID) => routeComputerApi(new Request(`https://blue.test/v1/computer/sessions/${sessionId}/secrets/${name}`, { method: "PUT", body: '{"value":"private"}' }), env, person, "org_1", stub, `/sessions/${sessionId}/secrets/${name}`);
    expect((await go("TOKEN")).status).toBe(204);
    expect(seen).toEqual([{ op: "secrets.session.put", sessionId: SID, name: "TOKEN", body: { value: "private" } }]);
    expect((await go("9BAD")).status).toBe(400);
    // A session Org does not show this principal.
    expect((await go("TOKEN", "cs_0000000000000000")).status).toBe(404);
    expect(seen).toHaveLength(1);
  });

  it("lists and deletes a session's own secrets: listing needs sessions:read, deleting secrets:write; Org's 404 first", async () => {
    const seen: unknown[] = [];
    const stub: ComputerApiStub = { computerApi: vi.fn(async (_a, _c, op) => (seen.push(op), { status: 204 })) };
    const go = (identity: RequestIdentity, method: string, path: string) =>
      routeComputerApi(new Request(`https://blue.test/v1/computer${path}`, { method }), env, identity, "org_1", stub, path);
    const reader = keyIdentity("org_1", "user_1", ["sessions:read"]);
    expect((await go(reader, "GET", `/sessions/${SID}/secrets`)).status).toBe(204);
    const refused = await go(reader, "DELETE", `/sessions/${SID}/secrets/TOKEN`);
    expect(await code(refused)).toMatchObject({ reason: "missing_scope", scope: "secrets:write" });
    expect((await go(person, "DELETE", `/sessions/${SID}/secrets/TOKEN`)).status).toBe(204);
    expect(await code(await go(person, "DELETE", `/sessions/${SID}/secrets/9BAD`))).toMatchObject({ code: "secret_not_found", message: "No such secret on this session." });
    expect((await go(person, "GET", "/sessions/cs_0000000000000000/secrets")).status).toBe(404);
    expect((await go(person, "DELETE", "/sessions/cs_0000000000000000/secrets/TOKEN")).status).toBe(404);
    expect(seen).toEqual([{ op: "secrets.session.list", sessionId: SID }, { op: "secrets.session.delete", sessionId: SID, name: "TOKEN" }]);
  });

  it("routes organization secrets to the Computer, needing secrets:write to change one", async () => {
    const seen: unknown[] = [];
    const stub: ComputerApiStub = { computerApi: vi.fn(async (_a, _c, op) => (seen.push(op), { status: 204 })) };
    const go = (identity: RequestIdentity, method: string, path: string, body?: string) =>
      routeComputerApi(new Request(`https://blue.test/v1/computer${path}`, { method, ...(body ? { body } : {}) }), {} as never, identity, "org_1", stub, path);
    const wildcard = keyIdentity("org_1", "user_1", ["sandbox:*"]);
    expect((await go(wildcard, "GET", "/secrets")).status).toBe(204);
    expect((await go(wildcard, "GET", "/secrets/API_KEY/events")).status).toBe(204);
    expect((await go(wildcard, "PUT", "/organization/secrets/API_KEY", '{"value":"v"}')).status).toBe(403);
    expect((await go(person, "PUT", "/organization/secrets/API_KEY", '{"value":"v"}')).status).toBe(204);
    expect((await go(person, "DELETE", "/organization/secrets/API_KEY")).status).toBe(204);
    expect((await go(person, "PUT", "/organization/secrets/9BAD", "{}")).status).toBe(400);
    expect((await go(person, "PUT", "/me/secrets/API_KEY", "{}")).status).toBe(409);
    expect(seen).toEqual([
      { op: "secrets.list" },
      { op: "secrets.events", name: "API_KEY" },
      { op: "secrets.put", name: "API_KEY", body: { value: "v" } },
      { op: "secrets.delete", name: "API_KEY" },
    ]);
  });
});
