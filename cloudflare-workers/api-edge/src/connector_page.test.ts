// Who the backend is told is finishing a connection (design 032 §5): taken from the dashboard
// session alone, since a wrong name here gives one person the use of another's account.
import { afterEach, expect, it, vi } from "vitest";

import worker, { type Env } from "./index";
import { mintSessionJWT, verifyJWT } from "./jwt";

const members: Record<string, Record<string, string>> = { alice: { role: "owner", user_name: "Alice", user_email: "alice@example.com", org_name: "Acme" } };
const PAGE = `/api/managed-agents/connect/cn_${"a".repeat(32)}/callback`;
const env = {
  OPENCOMPUTER_DB: { prepare: () => ({ bind: (org: string, user: string) => ({ first: async () => (org === "org-a" ? members[user] ?? null : null) }) }) },
  SESSION_JWT_SECRET: "session-secret",
  OC_MANAGED_AGENTS_SECRET: "assert-secret",
  MANAGED_AGENTS_API_URL: "https://managedagents.test",
  WORKER_ENV: "test",
} as unknown as Env;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

/** The headers the backend gets when a browser with these comes back from a service. */
async function passedOn(headers: Record<string, string>) {
  const upstream = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
  vi.stubGlobal("fetch", upstream);
  await worker.fetch(new Request(`https://app.example${PAGE}?state=s`, { headers }), env, ctx);
  return new Headers(upstream.mock.calls.find(([url]) => String(url).startsWith("https://managedagents.test"))![1]!.headers);
}

afterEach(() => vi.unstubAllGlobals());

it("names the person of the dashboard session, and passes the session itself no further", async () => {
  const session = await mintSessionJWT(env.SESSION_JWT_SECRET, "org-a", "alice", "pro");
  const headers = await passedOn({ cookie: `oc_session=${session}; __Secure-oc-connect-s=c` });
  expect(headers.get("cookie")).toBe("__Secure-oc-connect-s=c");
  expect(await verifyJWT("assert-secret", headers.get("x-opencomputer-agent-token")!, "opencomputer-edge")).toMatchObject({
    org_id: "org-a", user_id: "alice", role: "admin", user_name: "Alice", user_email: "alice@example.com", org_name: "Acme",
  });
});

it("names nobody for a browser that is not signed in, whatever it says of itself", async () => {
  const forged = await mintSessionJWT("another-secret", "org-a", "alice", "pro");
  const headers = await passedOn({ cookie: `oc_session=${forged}`, "x-opencomputer-agent-token": "made up", authorization: "Bearer made-up" });
  expect([headers.get("x-opencomputer-agent-token"), headers.get("authorization"), headers.get("cookie")]).toEqual([null, null, null]);
});

it("names nobody for a person who has left the organization", async () => {
  const session = await mintSessionJWT(env.SESSION_JWT_SECRET, "org-a", "bob", "pro");
  expect((await passedOn({ cookie: `oc_session=${session}` })).get("x-opencomputer-agent-token")).toBeNull();
});
