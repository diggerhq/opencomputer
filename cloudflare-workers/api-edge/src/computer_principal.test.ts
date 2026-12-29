// Computer keys (work 080): a typed principal and session on the assertion,
// and no route that creates, attaches or grants a credential.
import { afterEach, describe, expect, it, vi } from "vitest";

import { isGrantRoute, mintManagedAgentsAssertion, proxyManagedAgents } from "./managed_agents";

const SESSION = "T0TESTTEAM1:C0TESTCHAN1:1792176058.240229";
const COMPUTER = { orgID: "org_test", userID: "computer", principal: "computer" as const, sessionKey: SESSION };
const ENV = { MANAGED_AGENTS_API_URL: "https://managedagents.test", OC_MANAGED_AGENTS_SECRET: "test-secret" };


describe("computer principal", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["POST", "/connections"],
    ["PUT", "/connections/c1"],
    ["DELETE", "/connections/c1"],
    ["PUT", "/connections/con_1/grants/user/me"],
    ["POST", "/connectors"],
    ["PATCH", "/connectors/cn_1"],
    ["POST", "/connections/linear/link"],
    ["DELETE", "/connections/linear"],
    ["POST", "/connections/channel-identity/link"],
    ["POST", "/projects/p1/service-connections"],
    ["DELETE", "/projects/p1/service-connections"],
    ["POST", "/computer/service-connections"],
    ["DELETE", "/computer/service-connections"],
    ["POST", "/model-access/connections"],
    ["POST", "/model-access/connections/m1/complete"],
    ["PUT", "/projects/p1/model-access/bindings/openai/production"],
    ["POST", "/projects/p1/linear/connections"],
    ["PUT", "/linear/connections/l1/credentials"],
    ["POST", "/channels/slack/setups"],
    ["POST", "/channel-connections/claim"],
    ["POST", "/github/connect"],
    ["POST", "/projects/p1/github/connect"],
    ["POST", "/projects/p1/github/attach"],
    ["DELETE", "/projects/p1/github"],
    ["POST", "/computer/connection-link"],
    ["POST", "/computer/connection-link/grant"],
  ])("refuses %s %s", (method, suffix) => {
    expect(isGrantRoute(method, suffix)).toBe(true);
  });

  it("answers 403 to a computer key on a grant route and never reaches managed agents", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await proxyManagedAgents(
      new Request("https://app.opencomputer.dev/api/managed-agents/connections/linear/link", { method: "POST" }),
      ENV,
      COMPUTER,
      "/api/managed-agents",
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("computer_key_forbidden");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes MCP both ways as it is, errors included", async () => {
    const refusal = { jsonrpc: "2.0", id: 1, error: { code: -32020, message: "The Mcp-Name header does not match the request" } };
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(refusal, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const headers = { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "x", origin: "https://a.example" };
    const res = await proxyManagedAgents(
      new Request("https://app.opencomputer.dev/api/managed-agents/v1/mcp", { method: "POST", headers, body: "{}" }),
      ENV,
      COMPUTER,
      "/api/managed-agents",
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(refusal);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://managedagents.test/v1/mcp");
    expect(Object.fromEntries(init.headers as Headers)).toMatchObject(headers);
  });

  it("asserts that its session is a person's thread only when its key says so, and never without a session", async () => {
    const said = async (caller: object) => {
      const jwt = await mintManagedAgentsAssertion("test-secret", { orgID: "org_test", userID: "computer", ...caller });
      return (JSON.parse(atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>).session_person;
    };
    expect(await said({ ...COMPUTER, sessionPerson: true })).toBe(true);
    expect(await said(COMPUTER)).toBeUndefined();
    expect(await said({ sessionPerson: true })).toBeUndefined();
  });
});
