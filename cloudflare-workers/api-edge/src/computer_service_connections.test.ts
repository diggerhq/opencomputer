// Where each built-in account works (work 218): the dashboard's Connections page reads and changes it
// through its own mount, as the person signed in, and never changes it with the computer's own key.
import { afterEach, describe, expect, it, vi } from "vitest";

import { proxyManagedAgents } from "./managed_agents";

const ENV = {
  MANAGED_AGENTS_API_URL: "https://managedagents.test",
  OC_MANAGED_AGENTS_SECRET: "test-secret",
  COMPUTER_ENABLED_FOR_ALL: "true",
};
const PERSON = { orgID: "org_test", userID: "usr_dana", role: "admin" };
const COMPUTER = { orgID: "org_test", userID: "computer", principal: "computer", sessionKey: "s" };
const DASHBOARD = "/api/dashboard/managed-agents";

const attachment = {
  service: "linear",
  provider: "linear",
  label: "linear",
  connectionId: "con_1",
  connection: { id: "con_1", scopes: ["read"] },
  scope: "everyone",
  subject: "",
  grantedBy: "usr_dana",
  createdAt: "2026-12-29T00:00:00Z",
  updatedAt: "2026-12-29T00:00:00Z",
};
const shown = {
  service: "linear",
  label: "linear",
  connectionId: "con_1",
  scope: "everyone",
  subject: "",
  createdAt: "2026-12-29T00:00:00Z",
};

function send(method: string, caller: object, body?: object, under = "") {
  return proxyManagedAgents(
    new Request(`https://app.opencomputer.dev${DASHBOARD}/computer/service-connections${under}`, {
      method,
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    }),
    ENV,
    caller as never,
    DASHBOARD,
  );
}

function platform(answer: () => Response) {
  const calls: Array<{ url: string; method?: string; body: unknown; claims: Record<string, unknown> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      const text = init.body ? await new Response(init.body).text() : "";
      const token = [...(new Headers(init.headers) as unknown as Iterable<[string, string]>)]
        .map(([, value]) => value.replace(/^Bearer /, ""))
        .find((value) => value.split(".").length === 3);
      const claims = token ? (JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>) : {};
      calls.push({ url: String(url), method: init.method, body: text ? JSON.parse(text) : null, claims });
      return answer();
    }),
  );
  return calls;
}

describe("where a built-in account works", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is read through the dashboard, without what the page has no use for", async () => {
    const calls = platform(() => Response.json({ attachments: [attachment] }));
    const res = await send("GET", PERSON);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ attachments: [shown] });
    expect(calls[0]).toMatchObject({
      url: "https://managedagents.test/v1/computer/service-connections",
      method: "GET",
      claims: { user_id: "usr_dana", role: "admin", org_id: "org_test" },
    });
  });

  it("is turned on for everyone, and off, as the person who asks", async () => {
    let calls = platform(() => Response.json(attachment, { status: 201 }));
    let res = await send("POST", PERSON, { connectionId: "con_1" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual(shown);
    expect(calls[0]).toMatchObject({ method: "POST", body: { connectionId: "con_1" }, claims: { user_id: "usr_dana" } });

    calls = platform(() => new Response(null, { status: 204 }));
    const grant = { connectionId: "con_1", scope: "user", subject: "usr_dana" };
    res = await send("DELETE", PERSON, grant);
    expect(res.status).toBe(204);
    expect(calls[0]).toMatchObject({ method: "DELETE", body: grant });
  });

  it("passes the platform's refusal on in words for a person", async () => {
    platform(() => Response.json({ error: { code: "forbidden", message: "the computer" } }, { status: 403 }));
    const res = await send("POST", { ...PERSON, role: "member" }, { connectionId: "con_1" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: { code: "forbidden", message: "Only an organization admin can turn this on for everyone." },
    });
  });

  it.each([
    ["PUT", ""],
    ["PATCH", ""],
    ["GET", "/con_1"],
    ["POST", "/con_1"],
    ["DELETE", "/con_1"],
  ])("%s %s is no route here", async (method, under) => {
    const calls = platform(() => Response.json({}));
    const res = await send(method, PERSON, method === "GET" ? undefined : { connectionId: "con_1" }, under);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(calls).toEqual([]);
  });

  it.each(["POST", "DELETE"])("%s is refused to the computer's own key", async (method) => {
    const calls = platform(() => Response.json({}));
    const res = await send(method, COMPUTER, { connectionId: "con_1" });
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  // A key's read is passed on (see isGrantRoute) as the computer's own, which the platform refuses.
  it("asks for a key as the computer, never as a person, and passes the refusal on", async () => {
    const calls = platform(() => Response.json({ error: { code: "forbidden", message: "managed by people" } }, { status: 403 }));
    const res = await send("GET", COMPUTER);
    expect(res.status).toBe(403);
    expect(calls[0]!.claims).toMatchObject({ principal: "computer", session_key: "s", user_id: "computer" });
    expect(calls[0]!.claims).not.toHaveProperty("role");
  });
});
