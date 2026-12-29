// What a published bot's key gets from this Worker itself (design 031 3.2): a mistake here is a stranger's bot reading
// the organization's balance, or a person's session losing what it has.
import { afterEach, describe, expect, it, vi } from "vitest";

import { sessionKeyRefusal } from "./session_door";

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
    door(() => Response.json({ id: "usr_1" }));
    expect(await sessionKeyRefusal(ENV, SESSION, "GET", "/api/billing/credits")).toBeNull();
  });

  it("is refused when the door does not answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const answer of [() => new Response("down", { status: 500 }), () => Promise.reject(new Error("no route"))]) {
      door(answer);
      expect((await sessionKeyRefusal(ENV, SESSION, "GET", "/api/whoami"))?.status).toBe(503);
    }
    expect((await sessionKeyRefusal({ MANAGED_AGENTS_API_URL: ENV.MANAGED_AGENTS_API_URL }, SESSION, "GET", "/api/whoami"))?.status).toBe(503);
  });

  it("asks nothing for a route every session has, for a key that says it is a person's thread, or for anyone else's key", async () => {
    const asked = door(() => Response.json(REFUSAL, { status: 403 }));
    expect(await sessionKeyRefusal(ENV, { ...SESSION, sessionPerson: true }, "GET", "/api/billing/credits")).toBeNull();
    expect(await sessionKeyRefusal(ENV, SESSION, "POST", "/api/managed-agents/v1/mcp")).toBeNull();
    expect(await sessionKeyRefusal(ENV, SESSION, "GET", "/api/managed-agents/connections")).toBeNull();
    expect(await sessionKeyRefusal(ENV, PERSON, "GET", "/api/billing/credits")).toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });
});
