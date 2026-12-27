// The computer's session API at the edge (work 084): which routes are open,
// what the assertion says about the key, the wire Worker for workspace files,
// CORS, and telling blue about created and revoked keys.
import { afterEach, describe, expect, it, vi } from "vitest";

import worker, { type Env } from "./index";
import { isComputerApiRoute } from "./computer_api";

const ORG = "22222222-2222-4222-8222-222222222222";
const USER = "11111111-1111-4111-8111-111111111111";
const ORIGIN = "https://app.opencomputer.dev";
const BLUE = "https://managedagents.test";
const WIRE = "https://wire.test";

interface KeyRow {
  id: string;
  name: string;
  scopes: string;
  created_at: number;
  expires_at: number | null;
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
    this.db.reads.push({ sql: this.sql, args: this.args });
    if (this.sql.includes("FROM api_keys k")) {
      const row = this.db.keys.get(String(this.args[0]));
      if (!row) return null;
      return {
        org_id: ORG,
        created_by: USER,
        expires_at: row.expires_at,
        session_key: null,
        key_id: row.id,
        key_hash: this.args[0],
        key_name: row.name,
        key_scopes: row.scopes,
        key_created_at: row.created_at,
        user_name: "Igor",
        user_email: "igor@example.com",
        role: "admin",
      } as T;
    }
    if (this.sql.includes("SELECT role FROM org_memberships WHERE org_id")) {
      return { role: "owner" } as T;
    }
    if (this.sql.includes("SELECT key_hash FROM api_keys WHERE id")) {
      return { key_hash: `hash-${String(this.args[0])}` } as T;
    }
    if (this.sql.includes("FROM org_memberships m LEFT JOIN users u")) {
      return { role: "owner", user_name: "Igor", user_email: "igor@example.com" } as T;
    }
    if (this.sql.includes("SELECT id FROM api_keys WHERE key_hash")) {
      const row = this.db.keys.get(String(this.args[0]));
      return (row ? { id: row.id } : null) as T | null;
    }
    return null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: [] };
  }
  async run(): Promise<{ meta: { changes: number } }> {
    this.db.executed.push({ sql: this.sql, args: this.args });
    return { meta: { changes: 1 } };
  }
}

class FakeDB {
  keys = new Map<string, KeyRow>();
  reads: { sql: string; args: unknown[] }[] = [];
  executed: { sql: string; args: unknown[] }[] = [];
  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }
  async batch(stmts: FakeStatement[]) {
    return Promise.all(stmts.map((s) => s.run()));
  }
}

function testEnv(db: FakeDB, extra: Partial<Record<string, unknown>> = {}): Env {
  return {
    OPENCOMPUTER_DB: db,
    SESSIONS_KV: {},
    CREDIT_ACCOUNT: {},
    SESSION_JWT_SECRET: "test-session-secret",
    WORKOS_API_KEY: "sk_test",
    WORKOS_CLIENT_ID: "client_test",
    STRIPE_API_KEY: "",
    WORKER_ENV: "test",
    CF_ADMIN_SECRET: "",
    STRIPE_WEBHOOK_SECRET: "",
    EVENT_SECRET: "",
    MANAGED_AGENTS_API_URL: BLUE,
    OC_MANAGED_AGENTS_SECRET: "assert-secret",
    WIRE_HTTP_URL: WIRE,
    COMPUTER_ENABLED_FOR_ALL: "true",
    ...extra,
  } as unknown as Env;
}

function testCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: vi.fn((p: Promise<unknown>) => pending.push(p)),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.all(pending) };
}

// The isolate's auth cache outlives a test, so every test gets its own key.

function b64url(bytes: Uint8Array | ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sessionCookie(secret = "test-session-secret"): Promise<string> {
  const enc = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const input =
    b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" }))) +
    "." +
    b64url(
      enc.encode(
        JSON.stringify({
          iss: "opensandbox-session",
          sub: USER,
          iat: now,
          exp: now + 3600,
          org_id: ORG,
          user_id: USER,
          plan: "free",
        }),
      ),
    );
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(input));
  return `oc_session=${input}.${b64url(sig)}`;
}

// A JWT shaped like the removed act-as-org provisioning token.


function api(path: string, init?: RequestInit): Request {
  return new Request(`${ORIGIN}/api/managed-agents/computer${path}`, init);
}


afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("computer API allowlist", () => {
  // The agent's doc_read and doc_edit read this route; it was served and not open, so every Doc read answered 404.
  it.each([
    ["GET", "/computer/work/threads/cs_01h/doc"],
    ["GET", "/computer/work/threads/cs_01h/doc/revisions"],
    ["GET", "/computer/work/threads/cs_01h/doc/revisions/3"],
    ["PUT", "/computer/work/threads/cs_01h/doc"],
    ["PUT", "/computer/work/threads/cs_01h/bot"],
    // Every other route of the API is held to this list by managed-agents' test/computer-api-http-edge.test.ts.
    ["GET", "/computer/work/threads/cs_01h"],
  ])("opens %s %s", (method, suffix) => {
    expect(isComputerApiRoute(method, suffix)).toBe(true);
  });

  it.each([
    // Blue's internal key sync is the edge's to call, never a client's.
    ["POST", "/computer/keys/sync"],
    ["POST", "/computer/keys/revoke"],
    ["DELETE", "/computer/sessions/cs_01h"],
    ["POST", "/computer/sessions/cs_01h/aside"],
    ["PUT", "/computer/sessions/cs_01h/workspace/file"],
    ["POST", "/computer/sessions/cs_01h/turns/tn_1"],
    // Attachments: the row is made by the PUT of its id, there is no POST; the bytes never come here.
    ["POST", "/computer/sessions/cs_01h/attachments"],
    ["GET", "/computer/sessions/cs_01h/attachments/at_01h/content"],
    ["PUT", "/computer/sessions/cs_01h/attachments/at_01h/content"],
    ["GET", "/computer/sessions/cs_01h/attachments/at_01h/complete"],
    ["GET", "/computer/sessions/cs_01h/attachments/at_01h/fail"],
    ["PUT", "/computer/sessions/cs_01h/attachments/at_01h/url"],
    ["GET", "/computer/sessions/../me"],
    ["GET", "/computer/sessions/.hidden"],
    ["GET", "/computer/sessions/a%2Fb"],
    ["GET", "/computer/sessions/cs_01h/unknown"],
    ["POST", "/computer/slack/install"],
    ["PUT", "/computer/service-connections"],
    ["PUT", "/computer/settings"],
    ["GET", "/computer/settings/apiAccessDefault"],
    ["POST", "/computer/ci"],
    ["GET", "/computer/ci/jobs"],
    // No handler behind them in managed-agents.
    ["GET", "/computer/work/items"],
    ["GET", "/computer/work/items/22"],
    ["GET", "/computer/work/items/22/history"],
    ["GET", "/computer/work/sessions/cs_01h/items"],
    ["GET", "/computer/webhooks"],
    ["PUT", "/computer/webhooks/wh_1"],
    ["DELETE", "/computer/webhooks/wh_1"],
    ["POST", "/computer/work/items/22/close"],
    ["DELETE", "/computer/work/repository"],
    ["PUT", "/computer/work/repositories"],
    ["GET", "/computer/work/files"],
    ["POST", "/computer/work/sessions/cs_01h/items"],
    ["GET", "/computer/work/sessions/cs_01h"],
    ["GET", "/computer/work/sessions/../items"],
  ])("refuses %s %s", (method, suffix) => {
    expect(isComputerApiRoute(method, suffix)).toBe(false);
  });
});

describe("computer API proxy to blue", () => {

  it("refuses a cookie's unsafe call from another origin", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await worker.fetch(
      api("/sessions", {
        method: "POST",
        headers: { cookie: await sessionCookie(), origin: "https://evil.sb.opencomputer.dev" },
        body: "{}",
      }),
      testEnv(new FakeDB()),
      testCtx().ctx,
    );
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("key create and revoke tell blue", () => {

  it("reports a dashboard revoke by key id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const { ctx, settle } = testCtx();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/dashboard/api-keys/key-9`, {
        method: "DELETE",
        headers: { cookie: await sessionCookie() },
      }),
      testEnv(new FakeDB()),
      ctx,
    );
    expect(res.status).toBe(204);
    await settle();
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${BLUE}/v1/computer/keys/revoke`);
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({ keyId: "key-9" });
  });
});
