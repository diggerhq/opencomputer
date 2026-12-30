import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env, safeReturnTo } from "./index";
import { verifySessionKey } from "./session_key";
import { memberId } from "./principal";
import { d1Of, schemaDB } from "./test_sqlite_d1";

const orgID = "org-1";
const userID = "user-1";

class FakeStatement {
  constructor(private sql: string) {}

  bind(..._args: unknown[]) {
    return this;
  }

  async first<T>(): Promise<T | null> {
    if (this.sql.includes("FROM api_keys")) {
      return { org_id: orgID, created_by: userID, expires_at: null } as T;
    }
    if (this.sql.includes("SELECT plan FROM orgs")) {
      return { plan: "pro" } as T;
    }
    return null;
  }

  async all<T>() {
    return { results: [] as T[] };
  }

  async run() {
    return {};
  }

  // Mirrors D1's batch() per-statement result shape ({ results: [...] }):
  // single-row queries wrap first() in an array.
  async batchResult<T>(): Promise<{ results: T[] }> {
    const row = await this.first<T>();
    return { results: row ? [row] : [] };
  }
}

const env = {
  OPENCOMPUTER_DB: {
    prepare(sql: string) {
      return new FakeStatement(sql);
    },
    async batch(stmts: FakeStatement[]) {
      return Promise.all(stmts.map((s) => s.batchResult()));
    },
  },
  SESSIONS_KV: {},
  CREDIT_ACCOUNT: {},
  SESSION_JWT_SECRET: "test-secret",
  WORKOS_API_KEY: "",
  WORKOS_CLIENT_ID: "",
  STRIPE_API_KEY: "",
  WORKER_ENV: "test",
  CF_ADMIN_SECRET: "",
  STRIPE_WEBHOOK_SECRET: "",
  EVENT_SECRET: "",
} as unknown as Env;

const ctx = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
} as unknown as ExecutionContext;

// The scoped-secret boundary that lets the managed agents backend ensure-provision
// Managed without holding the broad CF_ADMIN_SECRET. Asserts the auth gate only
// (provisioning itself isn't exercised: getOrg → null → 500, which is still ≠ 401).
describe("/internal/model-billing/enable — scoped-secret auth boundary", () => {
  const ADMIN = "admin-secret";
  const MANAGED = "managed-secret";
  const authEnv = { ...env, CF_ADMIN_SECRET: ADMIN, OC_MANAGED_CRED_HMAC_SECRET: MANAGED } as unknown as Env;
  // HMAC-SHA256 hex via Web Crypto — mirrors the edge's hmacHex (node:crypto isn't in the
  // Worker tsconfig).
  const sign = async (secret: string, ts: string, body: string): Promise<string> => {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${body}`));
    return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  const post = async (path: string, secret: string, o: { ts?: string; sig?: string } = {}) => {
    const body = JSON.stringify({ org_id: "org-x" });
    const ts = o.ts ?? Math.floor(Date.now() / 1000).toString();
    const sig = o.sig ?? (await sign(secret, ts, body));
    return worker.fetch(
      new Request(`https://app.opencomputer.dev${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Timestamp": ts, "X-Signature": sig },
        body,
      }),
      authEnv,
      ctx,
    );
  };

  // Belt: if auth ever passes through to provisioning, fail fast instead of hitting the net.
  beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 502 }))));
  it("managed secret CANNOT call disable → 401", async () => {
    expect((await post("/internal/model-billing/disable", MANAGED)).status).toBe(401);
  });
});

describe("safeReturnTo — deferred-action deep-link validation", () => {
  it("rejects absolute and protocol-relative URLs", () => {
    expect(safeReturnTo("https://evil.com")).toBeNull();
    expect(safeReturnTo("//evil.com")).toBeNull();
    expect(safeReturnTo("javascript:alert(1)")).toBeNull();
  });
});

describe("/internal/computer-keys", () => {
  const MANAGED = "managed-secret";
  const SESSION = "cs_0123456789abcdef";
  const sign = async (secret: string, ts: string, body: string): Promise<string> => {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${body}`));
    return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  const post = async (secret: string, orgID: string, authEnv: Env, extra: Record<string, unknown> = {}) => {
    const body = JSON.stringify({ org_id: orgID, ...extra });
    const ts = Math.floor(Date.now() / 1000).toString();
    return worker.fetch(
      new Request("https://app.opencomputer.dev/internal/computer-keys", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Timestamp": ts, "X-Signature": await sign(secret, ts, body) },
        body,
      }),
      authEnv,
      ctx,
    );
  };

  it("refuses any other secret", async () => {
    const authEnv = { ...env, CF_ADMIN_SECRET: "admin", OC_MANAGED_CRED_HMAC_SECRET: MANAGED } as unknown as Env;
    expect((await post("admin", "org-x", authEnv)).status).toBe(401);
  });

  it("mints a one-hour key and touches no database for it", async () => {
    const authEnv = { ...env, SESSION_JWT_SECRET: "test-secret", OC_MANAGED_CRED_HMAC_SECRET: MANAGED, OPENCOMPUTER_DB: { prepare: () => { throw new Error("asked the database"); } } } as unknown as Env;
    const res = await post(MANAGED, "org-x", authEnv, { session_key: SESSION });
    expect(res.status).toBe(200);
    const out = (await res.json()) as { key: string; expiresAt: string };
    expect(out.key).toMatch(/^osb_s1_[\w-]+\.[\w-]+\.[\w-]+$/);
    const ttl = Date.parse(out.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(3500_000);
    expect(ttl).toBeLessThanOrEqual(3600_000);
  });

  it("signs that a session is a person's only when told exactly so", async () => {
    const authEnv = { ...env, SESSION_JWT_SECRET: "test-secret", OC_MANAGED_CRED_HMAC_SECRET: MANAGED } as unknown as Env;
    const person = async (extra: Record<string, unknown>) => {
      const { key } = (await (await post(MANAGED, "org-x", authEnv, { session_key: SESSION, ...extra })).json()) as { key: string };
      return (await verifySessionKey("test-secret", key))?.person;
    };
    expect(await person({ person: true })).toBe(true);
    for (const extra of [{}, { person: false }, { person: "true" }, { person: 1 }]) expect(await person(extra)).toBe(false);
  });

  it("refuses a key without a cs_ session: none reaches the whole organization", async () => {
    const authEnv = { ...env, SESSION_JWT_SECRET: "test-secret", OC_MANAGED_CRED_HMAC_SECRET: MANAGED } as unknown as Env;
    expect((await post(MANAGED, "org-x", authEnv)).status).toBe(400);
    expect((await post(MANAGED, "org-x", authEnv, { session_key: "T1:C1:1.2" })).status).toBe(400);
    expect((await post(MANAGED, "org-x", authEnv, { session_key: 7 })).status).toBe(400);
  });
});

describe("/internal/members", () => {
  const SECRET = "managed-secret";
  const [ANA, BEN] = ["user_01ARZ3NDEKTSV4RRFFQ69G5FAV", "11111111-1111-4111-8111-111111111111"];
  const db = schemaDB();
  for (const [org, user] of [["org-x", ANA], ["org-y", BEN]]) db.prepare("INSERT INTO org_memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'member', 1)").run(org, user);
  const authEnv = { ...env, CF_ADMIN_SECRET: "admin", OC_MANAGED_CRED_HMAC_SECRET: SECRET, OPENCOMPUTER_DB: d1Of(db) } as unknown as Env;
  const ask = async (org: string, members: unknown, { secret = SECRET, ts = String(Math.floor(Date.now() / 1000)) } = {}) => {
    const body = JSON.stringify({ org_id: org, members });
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${body}`)));
    const headers = { "X-Timestamp": ts, "X-Signature": [...mac].map((b) => b.toString(16).padStart(2, "0")).join("") };
    const res = await worker.fetch(new Request("https://app.opencomputer.dev/internal/members", { method: "POST", headers, body }), authEnv, ctx);
    return { status: res.status, body: (await res.json()) as { members?: string[] } };
  };

  it("answers with those asked about who are members of that organization, and with nobody else", async () => {
    const [ana, ben] = [await memberId(ANA), await memberId(BEN)];
    expect(await ask("org-x", [ana, ben, "usr_zzz"])).toEqual({ status: 200, body: { members: [ana] } });
    expect((await ask("org-y", [ana, ben])).body.members).toEqual([ben]);
    expect((await ask("org-x", [])).body.members).toEqual([]);
  });

  it("is for the managed secret alone, and for a request of now", async () => {
    expect((await ask("org-x", [], { secret: "admin" })).status).toBe(401);
    for (const ts of ["1", "soon"]) expect((await ask("org-x", [], { ts })).status).toBe(401);
    expect((await ask("org-x", "usr_a")).status).toBe(400);
  });
});
