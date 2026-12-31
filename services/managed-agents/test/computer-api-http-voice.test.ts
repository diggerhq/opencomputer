// Voice tokens (src/http/api/voice.ts): the edge holds the Gemini key and hands a person's browser a
// one-session token. Gemini is a fetch fake.

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import { GEMINI_TOKENS } from "../src/http/api/voice.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { agentIdentity, memberIdentity } from "./fixtures/identity.js";

const ORG = "org_1";
const member = memberIdentity(ORG, "user_01JABCDEFGHJKMNPQRSTVWXYZ0");

/** D1 over a real SQLite, with this change's migration: what voice.ts asks of it. */
function d1() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../migrations/0016_voice_minutes.sql"), "utf8"));
  const db = {
    prepare: (q: string) => {
      let args: unknown[] = [];
      const st = {
        bind: (...a: unknown[]) => ((args = a), st),
        first: async () => (sql.prepare(q).get(...(args as never[])) as unknown) ?? null,
        run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...(args as never[])).changes) } }),
      };
      return st;
    },
  };
  // Every test's minutes are one person's.
  const used = () => Number((sql.prepare("SELECT COALESCE(SUM(used_ms), 0) AS n FROM voice_minutes").get() as { n: number }).n);
  return { db, used };
}

async function call(o: { body?: unknown; identity?: RequestIdentity; env?: Record<string, unknown>; path?: string } = {}) {
  const path = o.path ?? "/work/voice/token";
  const url = new URL(`https://blue.test/v1/computer${path}`);
  const stub: ComputerApiStub = { computerApi: vi.fn() };
  const res = await routeComputerApi(
    new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(o.body ?? {}) }),
    (o.env ?? { GEMINI_API_KEY: "gem_key" }) as never,
    o.identity ?? member,
    ORG,
    stub,
    path,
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

describe("daily voice minutes", () => {
  const env = (db: unknown, minutes = "10") => ({ GEMINI_API_KEY: "gem_key", VOICE_DAILY_MINUTES: minutes, SERVERLESS_AGENTS_DB: db });

  it("reserves a token's time, at most what is left, and refuses past the cap", async () => {
    const seen = gemini();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { db, used } = d1();
    const first = await call({ env: env(db, "40") });
    expect(first.status).toBe(200);
    expect(first.body.limited).toBe(false);
    expect(first.body.id).toMatch(/^vs_/);
    expect(used()).toBe(30 * 60_000);
    const second = await call({ env: env(db, "40") });
    expect(second.body.limited).toBe(true);
    expect(second.body.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    expect(Date.parse(String(seen[1]!.body.expireTime))).toBe(second.body.expiresAt);
    const third = await call({ env: env(db, "40") });
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe("voice_limit");
    expect(seen).toHaveLength(2);
  });

  it("gives back what an ended session did not use, once", async () => {
    gemini();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { db, used } = d1();
    const t = await call({ env: env(db) });
    expect(used()).toBe(10 * 60_000);
    const end = await call({ env: env(db), path: "/work/voice/end", body: { id: t.body.id } });
    expect(end.status).toBe(200);
    expect(used()).toBe(end.body.usedMs);
    expect(used()).toBeLessThan(60_000);
    expect((await call({ env: env(db), path: "/work/voice/end", body: { id: t.body.id } })).status).toBe(404);
  });

  it("ends only the person's own session", async () => {
    gemini();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { db, used } = d1();
    const t = await call({ env: env(db) });
    const other = memberIdentity(ORG, "user_01JZZZZZZZZZZZZZZZZZZZZZZZ");
    expect((await call({ env: env(db), identity: other, path: "/work/voice/end", body: { id: t.body.id } })).status).toBe(404);
    expect(used()).toBe(10 * 60_000);
  });

  it("gives the reservation back when Gemini fails", async () => {
    gemini(() => new Response("nope", { status: 500 }));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { db, used } = d1();
    expect((await call({ env: env(db) })).status).toBe(502);
    expect(used()).toBe(0);
  });
});
