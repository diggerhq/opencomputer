import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { MutateReply } from "../src/actors/org/contract.js";
import { feed, mutate } from "../src/actors/org/feed.js";
import { HIGHLIGHT_MAX } from "../src/actors/org/mutations/table.js";
import { STEPS, completeFolded } from "../src/actors/org/schema.js";
import { patchSession } from "../src/actors/org/sessions.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";

/** Highlights (work 194): passages of a thread that stay marked, on a real Durable Object's storage. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T, steps = STEPS): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`highlights-${seq}-${Math.random()}`), async (_instance, state) => {
    const sql = sqlOf(state.storage);
    migrate(sql, steps);
    sql.exec("UPDATE meta SET org = 'org_t'");
    try {
      return await fn(sql);
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

const base = { org: "org_t", admin: false, credential: { id: "c", expiresAt: null } };
const member = (subject: string): Principal => ({
  ...base,
  subject,
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", `member:${subject}`],
});
const A = member("usr_a");
const B = member("usr_b");
const T = "cs_0000000000000001";
const agent: Principal = { ...base, subject: T, session: T, kind: "agent", via: "agent", scopes: ["work:read", "work:write"] as Principal["scopes"], audiences: [] };

function seedThread(sql: Sql, writers?: string[]): void {
  transact(sql, Date.now(), (tx) => {
    tx.addSession({ id: T, owner: "usr_a", origin: { type: "api", client: null, slack: null }, machine: "org_t", createdBy: "user:usr_a", summary: emptySummary({}, "First words"), ...(writers ? { writers } : {}) });
  });
}

let n = 0;
const send = (sql: Sql, p: Principal, name: string, args: Record<string, unknown>): MutateReply => {
  n += 1;
  return mutate(sql, Date.now() + n, p, { name, args }, `${name}:${n}`);
};
const ok = (r: MutateReply) => expect(r).not.toHaveProperty("error");
const id = (i: number) => `hl_${String(i).padStart(16, "0")}`;
const mark = (i: number, more: Record<string, unknown> = {}) => ({ highlightId: id(i), sid: T, seq: 7, passage: "the words", on: true, ...more });
type Frame = { rows: { kind: string; id: string; [k: string]: unknown }[]; gone: { kind: string; id: string }[]; to: string };
const read = (sql: Sql, p: Principal, after?: string) => feed(sql, Date.now(), p, after === undefined ? {} : { after }) as unknown as Frame;
const marks = (f: Frame) => f.rows.filter((r) => r.kind === "highlight");

describe("highlight.set", () => {
  it("marks a passage for everyone who sees the thread, and once however often it is marked", async () => {
    await withOrg((sql) => {
      seedThread(sql);
      ok(send(sql, A, "highlight.set", mark(1)));
      ok(send(sql, B, "highlight.set", mark(2)));
      ok(send(sql, A, "highlight.set", mark(3, { passage: "other words" })));
      expect(marks(read(sql, B)).map((r) => [r.id, r.sessionId, r.atSeq, r.passage, r.by])).toEqual([
        [id(1), T, 7, "the words", "user:usr_a"],
        [id(3), T, 7, "other words", "user:usr_a"],
      ]);
      expect(marks(read(sql, B))[0]!.createdAt).toEqual(expect.any(String));
    });
  });

  it("unmarks by where the passage is, whatever id is sent, and tells the feed; it can be marked again", async () => {
    await withOrg((sql) => {
      seedThread(sql);
      ok(send(sql, A, "highlight.set", mark(1)));
      const { to } = read(sql, A);
      ok(send(sql, B, "highlight.set", mark(9, { on: false })));
      expect(read(sql, A, to).gone).toEqual([{ kind: "highlight", id: id(1) }]);
      expect(marks(read(sql, A))).toEqual([]);
      ok(send(sql, B, "highlight.set", mark(9, { on: false })));
      ok(send(sql, A, "highlight.set", mark(2)));
      expect(marks(read(sql, A)).map((r) => r.id)).toEqual([id(2)]);
    });
  });

  it("is for those who may write to the thread", async () => {
    await withOrg((sql) => {
      seedThread(sql, ["user:usr_a"]);
      expect(send(sql, B, "highlight.set", mark(1))).toMatchObject({ error: { code: "not_found" } });
      expect(send(sql, agent, "highlight.set", mark(1))).toMatchObject({ error: { code: "not_found" } });
      expect(send(sql, A, "highlight.set", mark(1, { sid: "cs_0000000000000009" }))).toMatchObject({ error: { code: "not_found" } });
      ok(send(sql, A, "highlight.set", mark(1)));
      expect(send(sql, B, "highlight.set", mark(1, { on: false }))).toMatchObject({ error: { code: "not_found" } });
    });
  });

  it("refuses what is not a passage, an id that is another's, and more than a thread holds", async () => {
    await withOrg((sql) => {
      seedThread(sql);
      for (const bad of [{ highlightId: "x" }, { sid: "x" }, { seq: 0 }, { seq: 1.5 }, { passage: " " }, { passage: "a".repeat(HIGHLIGHT_MAX.passage + 1) }, { on: undefined }]) {
        expect(send(sql, A, "highlight.set", mark(1, bad))).toMatchObject({ error: { code: "invalid_request" } });
      }
      ok(send(sql, A, "highlight.set", mark(1)));
      expect(send(sql, A, "highlight.set", mark(1, { passage: "else" }))).toMatchObject({ error: { code: "taken" } });
      for (let i = 2; i <= HIGHLIGHT_MAX.count; i++) sql.exec("INSERT INTO highlight VALUES (?, ?, ?, 'p', 'user:usr_a', 1, 1, 'org')", id(i), T, i + 100);
      expect(send(sql, A, "highlight.set", mark(9999, { passage: "one more" }))).toMatchObject({ error: { code: "refused", reason: "too_many_highlights" } });
    });
  });
});

describe("a highlight follows its thread", () => {
  it("into another audience, and is told gone to the one it left", async () => {
    await withOrg((sql) => {
      seedThread(sql);
      ok(send(sql, A, "highlight.set", mark(1)));
      const { to } = read(sql, B);
      patchSession(sql, Date.now(), A, T, { access: { mode: "owner" } } as never);
      expect(read(sql, B, to).gone).toContainEqual({ kind: "highlight", id: id(1) });
      expect(marks(read(sql, B))).toEqual([]);
      expect(marks(read(sql, A)).map((r) => r.id)).toEqual([id(1)]);
    });
  });

  it("stays in the snapshot when the thread is in Earlier, and goes when it is deleted", async () => {
    await withOrg((sql) => {
      seedThread(sql);
      ok(send(sql, A, "highlight.set", mark(1)));
      sql.exec("UPDATE session SET earlier_at = 1 WHERE id = ?", T);
      const f = read(sql, A);
      expect(marks(f).map((r) => r.id)).toEqual([id(1)]);
      ok(send(sql, A, "thread.delete", { sid: T }));
      expect(read(sql, A, f.to).gone).toContainEqual({ kind: "highlight", id: id(1) });
    });
  });

  it("an older client is sent none", async () => {
    await withOrg((sql) => {
      seedThread(sql);
      ok(send(sql, A, "highlight.set", mark(1)));
      const f = feed(sql, Date.now(), A, { legacy: true }) as unknown as Frame;
      expect(marks(f)).toEqual([]);
    });
  });
});

describe("the step that adds the table", () => {
  it("runs on a store from before it, and again by completeFolded, keeping what is there", async () => {
    await withOrg((sql) => {
      migrate(sql, STEPS);
      seedThread(sql);
      ok(send(sql, A, "highlight.set", mark(1)));
      completeFolded(sql);
      expect(marks(read(sql, A))).toHaveLength(1);
    }, STEPS.slice(0, STEPS.findIndex((step) => step.name === "highlightTable")));
  });
});
