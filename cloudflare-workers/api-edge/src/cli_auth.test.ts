import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./index";

const userID = "11111111-1111-4111-8111-111111111111";
const orgID = "22222222-2222-4222-8222-222222222222";

interface CapturedStatement {
  sql: string;
  args: unknown[];
}

interface FakeMembership {
  id: string;
  name: string;
  plan: string;
  is_personal: number;
  workos_org_id: string | null;
  membership_created_at: number;
  org_created_at: number;
}

class FakeStatement {
  private args: unknown[] = [];

  constructor(
    private readonly db: FakeDB,
    private readonly sql: string,
  ) {}

  bind(...args: unknown[]): this {
    this.args = args;
    return this;
  }

  async first<T>(): Promise<T | null> {
    if (this.sql.includes("FROM users WHERE workos_user_id")) {
      if (!this.db.user) return null;
      return this.db.user as T;
    }
    if (this.sql.includes("SELECT role FROM org_memberships WHERE org_id")) {
      return { role: "owner" } as T;
    }
    if (this.sql.includes("FROM api_keys WHERE id")) {
      return {
        id: "key-1",
        key_prefix: "osb_abcd",
        scopes: "sandbox:*",
        last_used: null,
        expires_at: null,
        created_at: 1700000000,
      } as T;
    }
    if (
      this.sql.includes("FROM api_keys WHERE key_hash") ||
      this.sql.includes("FROM api_keys k")
    ) {
      return {
        org_id: orgID,
        created_by: userID,
        expires_at: null,
        role: "admin",
      } as T;
    }
    if (this.sql.includes("SELECT o.name AS org_name")) {
      return { org_name: "Igor's workspace", email: "igor@example.com" } as T;
    }
    if (this.sql.includes("JOIN org_memberships") && this.sql.includes("LIMIT 1")) {
      return (this.db.memberships[0] ?? null) as T | null;
    }
    return null;
  }

  async all<T>(): Promise<{ results: T[] }> {
    if (this.sql.includes("FROM invitations")) {
      return { results: this.db.pendingInvitations as T[] };
    }
    if (this.sql.includes("JOIN org_memberships")) {
      return { results: this.db.memberships as T[] };
    }
    return { results: [] };
  }

  async run(): Promise<Record<string, never>> {
    this.db.executed.push({ sql: this.sql, args: this.args });
    if (this.sql.includes("INSERT INTO users")) {
      this.db.user = {
        id: String(this.args[0]),
        email: String(this.args[1]),
        name: String(this.args[3]),
      };
    }
    return {};
  }
}

class FakeDB {
  executed: CapturedStatement[] = [];
  // Every SQL string prepared, read or write, so a test can prove a table was
  // never touched.
  prepared: string[] = [];
  memberships: FakeMembership[];
  pendingInvitations: { id: string; org_id: string; role: string }[] = [];
  user: { id: string; email: string; name: string } | null;

  constructor(
    memberships?: FakeMembership[],
    user: { id: string; email: string; name: string } | null = {
      id: userID,
      email: "igor@example.com",
      name: "Igor",
    },
  ) {
    this.memberships = memberships ?? [{
      id: orgID,
      name: "Igor's workspace",
      plan: "free",
      is_personal: 1,
      workos_org_id: null,
      membership_created_at: 1,
      org_created_at: 1,
    }];
    this.user = user;
  }

  prepare(sql: string): FakeStatement {
    this.prepared.push(sql);
    return new FakeStatement(this, sql);
  }

  async batch(stmts: FakeStatement[]): Promise<Record<string, never>[]> {
    return Promise.all(stmts.map((s) => s.run()));
  }
}

function testEnv(db = new FakeDB()): Env {
  return {
    OPENCOMPUTER_DB: db,
    SESSIONS_KV: {},
    CREDIT_ACCOUNT: {},
    CLI_AUTH_START_RATE_LIMIT: {
      limit: vi.fn(async () => ({ success: true })),
    },
    CLI_AUTH_EXCHANGE_RATE_LIMIT: {
      limit: vi.fn(async () => ({ success: true })),
    },
    SESSION_JWT_SECRET: "test-session-secret",
    WORKOS_API_KEY: "sk_test",
    WORKOS_CLIENT_ID: "client_test",
    STRIPE_API_KEY: "",
    WORKER_ENV: "test",
    CF_ADMIN_SECRET: "",
    STRIPE_WEBHOOK_SECRET: "",
    EVENT_SECRET: "",
  } as unknown as Env;
}

const ctx = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
} as unknown as ExecutionContext;

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://app.opencomputer.dev${path}`, init);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CLI device authorization edge contract", () => {

  it("creates one ordinary key while keeping provider tokens and plaintext out of D1", async () => {
    const db = new FakeDB();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const providerFetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({
      user: {
        id: "workos-user",
        email: "igor@example.com",
        first_name: "Igor",
      },
      access_token: "workos-access-secret",
      refresh_token: "workos-refresh-secret",
    }));
    vi.stubGlobal("fetch", providerFetch);

    const resp = await worker.fetch(request("/auth/cli/device/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: "opaque", credential_name: "oc CLI on test" }),
    }), testEnv(db), ctx);

    expect(resp.status).toBe(200);
    expect(resp.headers.get("cache-control")).toBe("no-store");
    const body = await resp.json<{
      status: string;
      credential: { id: string; key: string; key_prefix: string; name: string };
      user: { id: string; email: string; name: string };
      org: { id: string; name: string };
    }>();
    expect(body.status).toBe("authorized");
    expect(body.credential.key).toMatch(/^osb_[0-9a-f]{64}$/);
    expect(body.user).toEqual({ id: userID, email: "igor@example.com", name: "Igor" });
    expect(body.org).toEqual({ id: orgID, name: "Igor's workspace" });
    expect(JSON.stringify(body)).not.toContain("workos-access-secret");
    expect(JSON.stringify(body)).not.toContain("workos-refresh-secret");

    const insert = db.executed.find((entry) => entry.sql.includes("INSERT INTO api_keys"));
    expect(insert).toBeDefined();
    expect(insert?.args[1]).toBe(orgID);
    expect(insert?.args[2]).toBe(userID);
    expect(insert?.args[3]).toMatch(/^[0-9a-f]{64}$/);
    expect(insert?.args).not.toContain(body.credential.key);
    expect(insert?.sql).not.toContain("sandbox:*");
    expect(insert?.args[8]).toBe("sessions:read,sessions:write,asks:answer,terminals");
    const [, providerInit] = providerFetch.mock.calls[0];
    const providerForm = new URLSearchParams(String(providerInit?.body));
    expect(providerForm.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(providerForm.get("device_code")).toBe("opaque");
    expect(providerForm.get("client_id")).toBe("client_test");
    expect(providerForm.has("client_secret")).toBe(false);
    expect(providerInit?.redirect).toBe("manual");
    const logs = logSpy.mock.calls.flat().join(" ");
    expect(logs).not.toContain("workos-access-secret");
    expect(logs).not.toContain("workos-refresh-secret");
    expect(logs).not.toContain(body.credential.key);
    expect(logs).not.toContain(body.credential.key_prefix);
    expect(logs).not.toContain("igor@example.com");
  });

  it("creates an Autumn org halted with no plan and no trial (169)", async () => {
    const db = new FakeDB([], null);
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({
      user: { id: "new-workos-user", email: "new@example.com", first_name: "New" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const resp = await worker.fetch(request("/auth/cli/device/exchange", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-ipcountry": "US" },
      body: JSON.stringify({ device_code: "opaque", credential_name: "oc CLI" }),
    }), { ...testEnv(db), AUTUMN_NEW_ORGS: "true", AUTUMN_SECRET_KEY: "autumn-test" }, ctx);
    expect(resp.status).toBe(200);

    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/customers"))).toBe(true);
    const orgInsert = db.executed.find((entry) => entry.sql.includes("INSERT INTO orgs"));
    expect(orgInsert?.args[5]).toBe("autumn");
    // is_halted, halted_at, halt_reason: walled until it subscribes to Max.
    expect(orgInsert?.args.slice(6)).toEqual([1, orgInsert?.args[4], "no_plan"]);
    expect(typeof orgInsert?.args[4]).toBe("number");
    expect(orgInsert?.sql).toContain("usage_plan, is_halted, halted_at, halt_reason");
    expect(orgInsert?.sql).toContain("'base', ?7, ?8, ?9");
    expect(orgInsert?.sql).not.toContain("trial_started_at");
  });
});

describe("CLI identity and credential lifecycle", () => {

  it("stores and returns an expiry when a dashboard key is created with one", async () => {
    const db = new FakeDB();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      user: { id: "workos-user", email: "igor@example.com", first_name: "Igor" },
    })));
    const login = "a".repeat(64);
    const callback = await worker.fetch(
      request(`/auth/callback?code=browser-code&state=${encodeURIComponent(JSON.stringify({ login }))}`, { headers: { cookie: `__Host-oc_login=${login}` } }),
      testEnv(db),
      ctx,
    );
    const cookie = callback.headers.get("set-cookie")?.split(";", 1)[0];
    const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    expiresAt.setMilliseconds(0);

    const resp = await worker.fetch(request("/api/dashboard/api-keys", {
      method: "POST",
      headers: {
        cookie: cookie ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "Expiring key", expiresAt: expiresAt.toISOString() }),
    }), testEnv(db), ctx);
    expect(resp.status).toBe(201);
    const body = await resp.json<Record<string, unknown>>();
    expect(body.expiresAt).toBe(expiresAt.toISOString());
    const insert = db.executed.find((entry) =>
      entry.sql.includes("INSERT INTO api_keys") && entry.args[5] === "Expiring key"
    );
    expect(insert?.args[7]).toBe(expiresAt.getTime() / 1000);
  });
});
