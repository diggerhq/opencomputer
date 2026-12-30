// Voice tokens (src/http/api/voice.ts): the edge holds the Gemini key and hands a person's browser a
// one-session token. Gemini is a fetch fake.

import { afterEach, describe, expect, it, vi } from "vitest";

import { routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import { GEMINI_TOKENS } from "../src/http/api/voice.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { agentIdentity, memberIdentity } from "./fixtures/identity.js";

const ORG = "org_1";
const member = memberIdentity(ORG, "user_01JABCDEFGHJKMNPQRSTVWXYZ0");

async function call(o: { body?: unknown; identity?: RequestIdentity; env?: Record<string, unknown> } = {}) {
  const url = new URL("https://blue.test/v1/computer/work/voice/token");
  const stub: ComputerApiStub = { computerApi: vi.fn() };
  const res = await routeComputerApi(
    new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(o.body ?? {}) }),
    (o.env ?? { GEMINI_API_KEY: "gem_key" }) as never,
    o.identity ?? member,
    ORG,
    stub,
    "/work/voice/token",
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function gemini(answer: () => Response = () => Response.json({ name: "auth_tokens/abc" })) {
  const seen: { url: string; key: string | null; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    seen.push({ url: String(input), key: new Headers(init.headers).get("x-goog-api-key"), body: JSON.parse(String(init.body)) });
    return answer();
  }));
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

describe("POST /work/voice/token", () => {
  it("mints a one-session token with the server key and answers only the token", async () => {
    const seen = gemini();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const r = await call({ body: { use: "dictation" } });
    expect(r.status).toBe(200);
    expect(r.body.token).toBe("auth_tokens/abc");
    expect(r.body.expiresAt).toBeGreaterThan(Date.now());
    expect(JSON.stringify(r.body)).not.toContain("gem_key");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(GEMINI_TOKENS);
    expect(seen[0]!.key).toBe("gem_key");
    expect(seen[0]!.body.uses).toBe(1);
  });

  it("is unavailable without a key, so the app falls back", async () => {
    const seen = gemini();
    const r = await call({ env: {} });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("feature_unavailable");
    expect(seen).toHaveLength(0);
  });

  it("refuses agents and unknown uses", async () => {
    gemini();
    expect((await call({ identity: agentIdentity(ORG, "cs_0123456789abcdef", ["sessions:read"]) })).status).toBe(403);
    expect((await call({ body: { use: "phone" } })).status).toBe(400);
  });

  it("answers 502 when Gemini fails", async () => {
    gemini(() => new Response("nope", { status: 500 }));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const r = await call();
    expect(r.status).toBe(502);
    expect(r.body.error.code).toBe("upstream_unavailable");
  });
});
