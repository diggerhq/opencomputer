import { afterEach, describe, expect, it, vi } from "vitest";

import type { AutumnEnv } from "./autumn_webhook";
import {
  ciOverflowCharge,
  ciUsageInternal,
  decideCiOverflowAdmission,
} from "./ci_usage";

async function hmacHex(secret: string, data: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface Call {
  sql: string;
  args: unknown[];
}

function fakeDB(answers: { halted?: number; spent?: number; minutes?: number } = {}) {
  const calls: Call[] = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => {
          calls.push({ sql, args });
          if (sql.includes("FROM orgs")) return { is_halted: answers.halted ?? 0 };
          if (sql.includes("SUM(minutes)")) return { minutes: answers.minutes ?? 0, spent: answers.spent ?? 0 };
          if (sql.includes("SUM(cost_usd)")) return { spent: answers.spent ?? 0 };
          return null;
        },
        run: async () => {
          calls.push({ sql, args });
          return { meta: { changes: 1 } };
        },
      }),
    }),
  } as unknown as D1Database;
  return { db, calls };
}

function env(db: D1Database): AutumnEnv {
  return {
    AUTUMN_SECRET_KEY: "autumn-secret",
    AUTUMN_BASE_URL: "https://autumn.test/v1",
    AUTUMN_WEBHOOK_SECRET: "whsec_test",
    EVENT_SECRET: "event-secret",
    AGENT_RUNTIME_USAGE_HMAC_SECRET: "usage-secret",
    OPENCOMPUTER_DB: db,
  };
}

async function post(fields: Record<string, unknown>, e: AutumnEnv, secret = "usage-secret") {
  const body = JSON.stringify({
    org_id: "org_1",
    job_id: 9001,
    size: "2x8",
    region: "us-east-1",
    instance_id: "vm-1",
    started_at: "2026-12-11T10:00:00.000Z",
    ended_at: "2026-12-11T10:12:34.000Z",
    idempotency_key: "ci-overflow-org_1-9001",
    ...fields,
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const path = "/internal/ci-usage";
  const sig = await hmacHex(secret, `${ts}.${path}.${body}`);
  return ciUsageInternal(new Request(`https://api.test${path}`, { method: "POST", headers: { "X-Timestamp": ts, "X-Signature": sig }, body }), e);
}

describe("CI overflow metering math", () => {
  it("charges whole minutes, rounded up, times one unit per 2 vCPU, at $0.0012 a unit", () => {
    expect(ciOverflowCharge("2x8", 754)).toEqual({ minutes: 13, units: 13, costUsd: 0.0156 });
    expect(ciOverflowCharge("4x16", 60)).toEqual({ minutes: 1, units: 2, costUsd: 0.0024 });
    expect(ciOverflowCharge("8x32", 3600)).toEqual({ minutes: 60, units: 240, costUsd: 0.288 });
    // A runner that ended at once still costs its first minute.
    expect(ciOverflowCharge("2x8", 0)).toEqual({ minutes: 1, units: 1, costUsd: 0.0012 });
    expect(ciOverflowCharge("16x64", 60)).toBeNull();
    expect(ciOverflowCharge("2x8", -1)).toBeNull();
  });
});

describe("CI overflow admission", () => {
  const ok = { halted: false, creditsRemaining: 5, spentUsd: 10, capUsd: 50 };

  it("refuses a halted org, one out of credits, and one at its cap", () => {
    expect(decideCiOverflowAdmission({ ...ok, halted: true }).reason).toBe("halted");
    expect(decideCiOverflowAdmission({ ...ok, creditsRemaining: 0 }).reason).toBe("insufficient_credits");
    expect(decideCiOverflowAdmission({ ...ok, creditsRemaining: null }).reason).toBe("insufficient_credits");
    expect(decideCiOverflowAdmission({ ...ok, spentUsd: 50 }).reason).toBe("cap_reached");
    expect(decideCiOverflowAdmission({ ...ok, capUsd: 0 }).reason).toBe("cap_reached");
  });

  afterEach(() => vi.restoreAllMocks());
});

describe("/internal/ci-usage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("records the job and tracks ci_overflow_minutes under the job's key", async () => {
    const { db, calls } = fakeDB();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ balance: { remaining: 9.5 } }));
    const response = await post({ size: "4x16" }, env(db));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, minutes: 13, units: 26, costUsd: 0.0312 });
    const insert = calls.find((c) => c.sql.includes("INSERT INTO ci_overflow_usage"))!;
    expect(insert.sql).toContain("ON CONFLICT (org_id, job_id) DO NOTHING");
    expect(insert.args.slice(0, 4)).toEqual(["org_1", 9001, "2026-12", "4x16"]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://autumn.test/v1/track");
    expect(JSON.parse(String(init!.body))).toEqual({
      customer_id: "org_1",
      feature_id: "ci_overflow_minutes",
      value: 26,
      idempotency_key: "ci-overflow-org_1-9001",
    });
  });

  it("refuses a bad signature, an unknown size and times out of order", async () => {
    const { db } = fakeDB();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ balance: { remaining: 1 } }));
    expect((await post({}, env(db), "wrong")).status).toBe(401);
    expect((await post({ size: "32x64" }, env(db))).status).toBe(400);
    expect((await post({ ended_at: "2026-12-11T09:00:00.000Z" }, env(db))).status).toBe(400);
  });

  it("answers 502 when Autumn fails, so the caller retries the same key", async () => {
    const { db } = fakeDB();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("down", { status: 500 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post({}, env(db))).status).toBe(502);
  });
});
