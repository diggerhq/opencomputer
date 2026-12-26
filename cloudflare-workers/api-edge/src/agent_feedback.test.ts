import { beforeEach, describe, expect, it } from "vitest";
import {
  handleAgentFeedback,
  type AgentFeedbackEnv,
} from "./agent_feedback";

// The tsconfig is workers-only (no @types/node), and vite's resolver doesn't
// know node:sqlite, so reach the Node 22 builtins via process.getBuiltinModule
// with minimal local typings. Running the module's SQL against the real
// migration beats a hand-rolled D1 fake.
interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}
interface DatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}
declare const process: { cwd(): string; getBuiltinModule(id: string): unknown };
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (path: string) => DatabaseSync };
const { readFileSync } = process.getBuiltinModule("node:fs") as { readFileSync(path: string, enc: "utf8"): string };

class Stmt {
  private params: unknown[] = [];
  constructor(private db: DatabaseSync, private sql: string) {}
  bind(...p: unknown[]): this {
    this.params = p;
    return this;
  }
  // node:sqlite supports ?NNN positional params natively; D1 uses the same form.
  private args(): unknown[] {
    return this.params.map((v) => (v === undefined ? null : v));
  }
  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.args()) as T | undefined) ?? null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.args()) as T[] };
  }
  async run(): Promise<{ success: true }> {
    this.db.prepare(this.sql).run(...this.args());
    return { success: true };
  }
}

function makeEnv(triageToken?: string): AgentFeedbackEnv {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(process.cwd() + "/migrations/0008_agent_feedback.sql", "utf8"));
  return {
    OPENCOMPUTER_DB: {
      prepare: (sql: string) => new Stmt(db, sql),
      batch: async (stmts: Stmt[]) => {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        return out;
      },
    } as unknown as D1Database,
    AGENT_FEEDBACK_TRIAGE_TOKEN: triageToken,
  };
}

const HOST = "https://app.test";

function call(env: AgentFeedbackEnv, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const req = new Request(HOST + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return handleAgentFeedback(req, env, new URL(req.url).pathname);
}

const validFeedback = {
  reporter: { agent_vendor: "anthropic", agent_product: "claude-code", agent_version: "1.2.3" },
  subject: { surface: "POST /api/sandboxes", domain: "app.opencomputer.dev", kind: "api_endpoint" },
  signal: { category: "bug", severity: "high", reproducibility: "always", confidence: 0.9 },
  content: { title: "create returns 500 when template missing", summary: "Expected 404 with a clear error." },
  evidence: [{ type: "http_summary", content: JSON.stringify({ status: 500 }) }],
};

let env: AgentFeedbackEnv;
beforeEach(() => {
  env = makeEnv("triage-secret");
});

describe("triage", () => {

  async function submit(title: string): Promise<{ feedback_id: string; receipt_id: string }> {
    const r = await call(env, "POST", "/api/v1/feedback", { ...validFeedback, content: { title } });
    const { receipt } = (await r.json()) as { receipt: { id: string; feedback_id: string } };
    return { feedback_id: receipt.feedback_id, receipt_id: receipt.id };
  }

  it("gates list/patch/delete/merge/agents behind the bearer token", async () => {
    const { feedback_id } = await submit("a");
    expect((await call(env, "GET", "/api/v1/feedback")).status).toBe(401);
    expect((await call(env, "PATCH", `/api/v1/feedback/${feedback_id}`, { status: "accepted" })).status).toBe(401);
    expect((await call(env, "DELETE", `/api/v1/feedback/${feedback_id}`)).status).toBe(401);
    expect((await call(env, "POST", "/api/v1/feedback/merge", { target_id: feedback_id, source_ids: [] })).status).toBe(401);
    expect((await call(env, "GET", "/api/v1/agents")).status).toBe(401);
    expect((await call(env, "GET", "/api/v1/feedback", undefined, { authorization: "Bearer wrong" })).status).toBe(401);
  });
});
