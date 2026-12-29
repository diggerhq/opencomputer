// What a published bot's key gets from this Worker itself (design 031 3.2): a mistake here is a stranger's bot reading
// the organization's balance, or a person's session losing what it has.
import { afterEach, describe, expect, it, vi } from "vitest";

import worker, { type Env } from "./index";
import { sessionKeyRefusal } from "./session_door";
import { mintSessionKey } from "./session_key";

const ENV = { MANAGED_AGENTS_API_URL: "https://managedagents.test", OC_MANAGED_AGENTS_SECRET: "test-secret" };
const SESSION = { orgID: "org_test", userID: "computer", principal: "computer" as const, sessionKey: "cs_1" };
const PERSON = { orgID: "org_test", userID: "usr_1" };
const REFUSAL = { error: { code: "published_bot", message: "A published bot cannot use this." } };

function door(answer: () => Response | Promise<Response>) {
  const asked = vi.fn(async (_url: string, _init: RequestInit) => answer());
  vi.stubGlobal("fetch", asked);
  return asked;
}

describe("a session's key at what the edge answers itself", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is refused where the platform's door refuses its session, in the door's words", async () => {
    const asked = door(() => Response.json(REFUSAL, { status: 403 }));
    for (const [method, path] of [["GET", "/api/billing/credits"], ["GET", "/api/whoami"], ["POST", "/api/managed-agents/sessions"], ["POST", "/api/managed-agents/v1/sessions"]] as const) {
      const refused = await sessionKeyRefusal(ENV, SESSION, method, path);
      expect([path, refused?.status, await refused?.json()]).toEqual([path, 403, REFUSAL]);
    }
    expect(asked.mock.calls.map(([url]) => url)).toEqual(Array(4).fill("https://managedagents.test/v1/me"));
  });

  it("goes on where the door lets its session by", async () => {
    door(() => Response.json({ userId: "computer", accountId: "org_test", organizationId: "org_test" }));
    expect(await sessionKeyRefusal(ENV, SESSION, "GET", "/api/billing/credits")).toBeNull();
  });

  it("is refused when the door does not answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const redirect = () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test" } });
    const others = [() => Response.json({ ok: true }), () => Response.json(null), () => new Response("<html>"), () => Response.json({ organizationId: "org_else" }), () => Response.json({ organizationId: "org_test" }, { status: 201 })];
    for (const answer of [() => new Response("down", { status: 500 }), () => Promise.reject(new Error("no route")), redirect, ...others]) {
      door(answer);
      expect((await sessionKeyRefusal(ENV, SESSION, "GET", "/api/whoami"))?.status).toBe(503);
    }
    // Followed, a redirect would hand the assertion on and take the other place's answer.
    const asked = door(redirect);
    await sessionKeyRefusal(ENV, SESSION, "GET", "/api/whoami");
    expect(asked.mock.calls[0]![1].redirect).toBe("manual");
    expect((await sessionKeyRefusal({ MANAGED_AGENTS_API_URL: ENV.MANAGED_AGENTS_API_URL }, SESSION, "GET", "/api/whoami"))?.status).toBe(503);
  });

  it("is refused when the door takes too long", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const waited = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new Error("too long")));
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => new Promise((_, reject) => init.signal?.aborted && reject(init.signal.reason)));
    expect((await sessionKeyRefusal(ENV, SESSION, "GET", "/api/whoami"))?.status).toBe(503);
    expect(waited.mock.calls[0]![0]).toBeLessThanOrEqual(10_000);
    waited.mockRestore();
  });

  it("passes a refusal on as what it is", async () => {
    door(() => new Response("<h1>No</h1>", { status: 403, headers: { "content-type": "text/html" } }));
    const refused = await sessionKeyRefusal(ENV, SESSION, "GET", "/api/whoami");
    expect([refused?.status, refused?.headers.get("content-type")]).toEqual([403, "text/html"]);
  });

  // Through the Worker: each place that answers or acts itself, which asks for itself.
  it.each([["GET", "/api/billing/credits"], ["GET", "/api/whoami"], ["POST", "/api/managed-agents/sessions"], ["GET", "/api/managed-agents/v1/projects"]])("is asked about before %s %s does anything", async (method, path) => {
    const asked = door(() => Response.json(REFUSAL, { status: 403 }));
    const env = { ...ENV, SESSION_JWT_SECRET: "test-session-secret", WORKER_ENV: "test", OPENCOMPUTER_DB: { prepare: () => { throw new Error("the database was read"); } } } as unknown as Env;
    const { key } = await mintSessionKey("test-session-secret", "org_test", "cs_0123456789abcdef");
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const answer = await worker.fetch(new Request(`https://app.opencomputer.dev${path}`, { method, headers: { "x-api-key": key } }), env, ctx);
    expect([answer.status, await answer.json()]).toEqual([403, REFUSAL]);
    expect(asked.mock.calls.map(([url]) => String(url))).toEqual(["https://managedagents.test/v1/me"]);
  });

  it("asks nothing for a route every session has, for a key that says it is a person's thread, or for anyone else's key", async () => {
    const asked = door(() => Response.json(REFUSAL, { status: 403 }));
    expect(await sessionKeyRefusal(ENV, { ...SESSION, sessionPerson: true }, "GET", "/api/billing/credits")).toBeNull();
    expect(await sessionKeyRefusal(ENV, SESSION, "POST", "/api/managed-agents/v1/mcp")).toBeNull();
    expect(await sessionKeyRefusal(ENV, SESSION, "GET", "/api/managed-agents/connections")).toBeNull();
    expect(await sessionKeyRefusal(ENV, SESSION, "PUT", "/api/managed-agents/computer/work/threads/cs_1/page")).toBeNull();
    expect(await sessionKeyRefusal(ENV, PERSON, "GET", "/api/billing/credits")).toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });
});
