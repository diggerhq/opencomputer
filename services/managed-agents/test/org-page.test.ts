import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { type Principal } from "../src/auth/principal.js";
import type { MutateReply, MutateRequest } from "../src/actors/org/contract.js";
import { STEPS, completeFolded } from "../src/actors/org/schema.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { acceptSummary, feed, mutate } from "../src/actors/org/feed.js";
import { repliesProblem, summaryProblem } from "../src/actors/org/mutations/summary-text.js";

/** What stands above a thread's text box (design 026 4.3; work 189), on a real Durable Object's storage. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg(fn: (sql: Sql) => void): Promise<void> {
  seq += 1;
  await runInDurableObject(ORGS.getByName(`page-${seq}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, STEPS);
    sql.exec("UPDATE meta SET org = 'org_t'");
    transact(sql, Date.now(), (tx) => {
      tx.addSession({ id: T, owner: "usr_a", origin: { type: "api", client: null, slack: null }, machine: "org_t", createdBy: "user:usr_a", summary: emptySummary({}, "First words") });
    });
    try {
      fn(sql);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const T = "cs_0000000000000001";
const base = { org: "org_t", admin: false, credential: { id: "c", expiresAt: null } };
const member = (subject: string): Principal => ({ ...base, subject, kind: "member", via: "app", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: ["org", `member:${subject}`] });
const agent: Principal = { ...base, subject: T, session: T, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] };
const A = member("usr_a");
const B = member("usr_b");

let n = 0;
const send = (sql: Sql, p: Principal, name: string, args: Record<string, unknown>, more: Partial<MutateRequest> = {}): MutateReply => {
  n += 1;
  return mutate(sql, Date.now() + n, p, { name, args, ...more }, `${name}:${n}`);
};
const value = <V>(r: MutateReply): V => {
  expect(r).not.toHaveProperty("error");
  return (r as { value?: V }).value as V;
};
const refusal = (r: MutateReply) => (r as { error: { code: string; reason?: string } }).error;
const page = (sql: Sql) => ((feed(sql, Date.now(), A, {}) as { rows: { kind: string; id: string }[] }).rows.find((r) => r.kind === "session" && r.id === T) as unknown as { page: { summary: string | null; at: string | null; replies: string[]; hiddenAt: string | null } }).page;
const need = (sql: Sql, id: string) => sql.exec<{ state: string; answer: string | null }>("SELECT state, answer FROM need WHERE id = ?", id)[0]!;
const ask = (sql: Sql, what: string) => value<{ needId: string }>(send(sql, agent, "thread.attention", { sid: T, what }, { anchor: { call: "call_1" } })).needId;
let revision = 0;
const says = (sql: Sql, cause: string | null = "person") => {
  revision += 1;
  n += 1;
  acceptSummary(sql, Date.now() + n, { sessionId: T, revision, summary: { ...emptySummary({}, "x"), revision }, occurrences: [{ epoch: 1, seq: revision, kind: "message.received", by: "user:usr_a", at: Date.now() + n, cause }] });
};
const notices = (sql: Sql) =>
  sql
    .exec<{ call: string; body: string }>("SELECT call, body FROM _owed ORDER BY n")
    .filter((r) => r.call === "SessionLog.accept")
    .map((r) => JSON.parse(r.body) as { body: { input: string }; cause?: string; principal?: Principal });

describe("page.set", () => {
  it("replaces what it names, keeps what it leaves out, and is the thread's own agent's", async () => {
    await withOrg((sql) => {
      expect(page(sql)).toEqual({ summary: null, at: null, replies: [], hiddenAt: null });
      expect(refusal(send(sql, agent, "page.set", { sid: T }))).toMatchObject({ code: "refused", reason: expect.stringContaining("no summary yet") });
      value(send(sql, agent, "page.set", { sid: T, summary: "Fixing the export.\n", replies: ["Ship it", " Ship  it ", "Wait"] }));
      expect(page(sql)).toMatchObject({ summary: "Fixing the export.", replies: ["Ship it", "Wait"], hiddenAt: null });
      const { at } = page(sql);
      value(send(sql, agent, "page.set", { sid: T }));
      expect(page(sql)).toMatchObject({ summary: "Fixing the export.", replies: ["Ship it", "Wait"] });
      expect(page(sql).at! > at!).toBe(true);
      value(send(sql, agent, "page.set", { sid: T, replies: [] }));
      expect(page(sql).replies).toEqual([]);
      for (const p of [A, B]) expect(refusal(send(sql, p, "page.set", { sid: T, summary: "Mine" }))).toMatchObject({ code: "not_found" });
    });
  });

  it("drops the suggested replies once the person says something", async () => {
    await withOrg((sql) => {
      value(send(sql, agent, "page.set", { sid: T, summary: "Ready.", replies: ["Ship it"] }));
      says(sql);
      expect(page(sql)).toMatchObject({ summary: "Ready.", replies: [] });
    });
  });

  it("refuses what is too long or not in the subset, saying what to change", () => {
    expect(summaryProblem("Fixing **the export**; `a | b` and 3 < 4 hold.\n\n### Done\n- [**Parser**](https://github.com/a/b/pull/1) merged\n- **Writer** next")).toBeNull();
    expect(summaryProblem("x".repeat(201))).toContain("201 characters; at most 200");
    expect(summaryProblem(`${"x".repeat(150)}\n\n${"y".repeat(500)}`)).toContain("at most 600");
    // A link counts as its words.
    expect(summaryProblem(`Ok.\n\n- [**A**](https://example.com/${"z".repeat(900)}) fine`)).toBeNull();
    expect(summaryProblem(`Ok.\n\n${"- a\n".repeat(9)}`)).toContain("9 bullets");
    expect(summaryProblem(`Ok.\n\n${"### L\n- a\n".repeat(4)}`)).toContain("4 labels");
    for (const [text, why] of [["- a", "Open it with"], ["Ok.\n\n| a | b |\n|---|---|", "table"], ["Ok.\n\n```\nx\n```", "code block"], ["Ok ![x](y)", "image"], ["Ok <b>x</b>", "HTML"], ["Ok.\n\n- a\n  - b", "one level"], ["Ok.\n\n1. a", "numbered"]] as const) expect(summaryProblem(text)).toContain(why);
    expect(repliesProblem(["a", "b", "c", "d"])).toContain("at most 3");
    expect(repliesProblem(["x".repeat(41)])).toContain("at most 40");
  });
});

describe("page.dismiss", () => {
  it("puts it away for the owner, until the agent writes something else", async () => {
    await withOrg((sql) => {
      value(send(sql, agent, "page.set", { sid: T, summary: "Ready.", replies: ["Ship it"] }));
      for (const p of [B, agent]) expect(refusal(send(sql, p, "page.dismiss", { sid: T }))).toMatchObject({ code: "not_found" });
      const { op } = value<{ op: string }>(send(sql, A, "page.dismiss", { sid: T }));
      expect(page(sql)).toMatchObject({ summary: "Ready.", replies: [], hiddenAt: expect.any(String) });
      expect(notices(sql)).toEqual([]);
      value(send(sql, A, "undo", { opId: op }));
      expect(page(sql)).toMatchObject({ replies: ["Ship it"], hiddenAt: null });
      value(send(sql, A, "page.dismiss", { sid: T }));
      // Saying it again is nothing new.
      value(send(sql, agent, "page.set", { sid: T }));
      value(send(sql, agent, "page.set", { sid: T, summary: "Ready.", replies: [] }));
      expect(page(sql).hiddenAt).not.toBeNull();
      value(send(sql, agent, "page.set", { sid: T, summary: "Shipped." }));
      expect(page(sql)).toMatchObject({ summary: "Shipped.", replies: [], hiddenAt: null });
    });
  });

  it("closes the question shown, keeps the rest while another is open, and tells the agent with the next message", async () => {
    await withOrg((sql) => {
      value(send(sql, agent, "page.set", { sid: T, summary: "Two questions." }));
      const first = ask(sql, "Which database?");
      const second = ask(sql, "Which region?");
      value(send(sql, A, "page.dismiss", { sid: T, needId: first }));
      expect(need(sql, first)).toEqual({ state: "void", answer: JSON.stringify({ via: "dismiss" }) });
      expect(need(sql, second).state).toBe("open");
      expect(page(sql).hiddenAt).toBeNull();
      expect(refusal(send(sql, A, "page.dismiss", { sid: T, needId: first }))).toMatchObject({ reason: "not_open" });
      const { op } = value<{ op: string }>(send(sql, A, "page.dismiss", { sid: T, needId: second }));
      expect(page(sql).hiddenAt).not.toBeNull();
      expect(sql.exec<{ blocked: number }>("SELECT blocked FROM session WHERE id = ?", T)[0]!.blocked).toBe(0);
      value(send(sql, A, "undo", { opId: op }));
      expect(need(sql, second)).toEqual({ state: "open", answer: null });
      expect(sql.exec<{ blocked: number }>("SELECT blocked FROM session WHERE id = ?", T)[0]!.blocked).toBe(1);
      expect(notices(sql)).toEqual([]);
      value(send(sql, A, "page.dismiss", { sid: T, needId: second }));
      says(sql);
      const told = notices(sql);
      expect(told).toHaveLength(1);
      expect(told[0]!.body.input).toContain("put away these needs");
      expect(told[0]!.body.input).toContain(first);
      expect(told[0]!.body.input).toContain(second);
      says(sql);
      expect(notices(sql)).toHaveLength(1);
    });
  });

  it("closes the proposal shown", async () => {
    await withOrg((sql) => {
      value(send(sql, agent, "proposal.create", { proposalId: "prp_0000000000000001", kind: "done", target: T, what: "Finished" }));
      const { op } = value<{ op: string }>(send(sql, A, "page.dismiss", { sid: T, proposalId: "prp_0000000000000001" }));
      const state = () => sql.exec<{ state: string }>("SELECT state FROM proposal")[0]!.state;
      expect(state()).toBe("dismissed");
      expect(page(sql).hiddenAt).not.toBeNull();
      value(send(sql, A, "undo", { opId: op }));
      expect(state()).toBe("open");
    });
  });
});

describe("one answer, one question", () => {
  it("an answer from a card leaves the others open, also when its message reaches the log", async () => {
    await withOrg((sql) => {
      const first = ask(sql, "Which database?");
      const second = ask(sql, "Which region?");
      value(send(sql, A, "need.answer", { needId: first, text: "Postgres" }));
      const [turn, told] = notices(sql);
      expect(turn).toMatchObject({ body: { input: "Postgres" }, cause: `answer:${first}` });
      expect(told!.body.input).toContain("still open");
      expect(told!.body.input).toContain(second);
      says(sql, `answer:${first}`);
      expect(need(sql, second).state).toBe("open");
      expect(notices(sql)).toHaveLength(2);
      // Any other message of a person still answers every open one (Slack, a message with files).
      says(sql);
      expect(need(sql, second).state).toBe("answered");
    });
  });
});

it("a store from before the steps were folded gets the page's columns", async () => {
  await withOrg((sql) => {
    for (const c of ["page_summary", "page_summary_at", "page_replies", "page_replies_at", "page_hidden_at"]) sql.exec(`ALTER TABLE session DROP COLUMN ${c}`);
    completeFolded(sql);
    completeFolded(sql);
    expect(page(sql).summary).toBeNull();
  });
});
