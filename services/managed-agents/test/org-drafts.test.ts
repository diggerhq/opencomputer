import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { MutateReply } from "../src/actors/org/contract.js";
import { feed, mutate } from "../src/actors/org/feed.js";
import { mergeDraft } from "../src/actors/org/mutations/draft.js";
import { STEPS } from "../src/actors/org/schema.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import { migrate } from "../src/durable/migrations.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";

/** Drafts (work 215): what a person typed and has not sent, kept for their other devices, on a real Durable Object's storage. */

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
let seq = 0;

async function withOrg<T>(fn: (sql: Sql) => Promise<T> | T, steps = STEPS): Promise<T> {
  seq += 1;
  return runInDurableObject(ORGS.getByName(`drafts-${seq}-${Math.random()}`), async (_instance, state) => {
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

function seedThread(sql: Sql): void {
  transact(sql, Date.now(), (tx) => {
    tx.addSession({ id: T, owner: "usr_a", origin: { type: "api", client: null, slack: null }, machine: "org_t", createdBy: "user:usr_a", summary: emptySummary({}, "First words") });
  });
}

let n = 0;
const send = (sql: Sql, p: Principal, name: string, args: Record<string, unknown>): MutateReply => {
  n += 1;
  return mutate(sql, Date.now() + n, p, { name, args }, `${name}:${n}`);
};
const save = (sql: Sql, p: Principal, box: string, text: string, base: number, unsent?: string | null) => {
  const r = send(sql, p, "draft.set", { box, text, base, ...(unsent !== undefined ? { unsent } : {}) });
  if ("error" in r) throw new Error(`refused: ${JSON.stringify(r.error)}`);
  return r.value as { rev: number; text: string };
};
type Frame = { rows: { kind: string; id: string; [k: string]: unknown }[]; gone: { kind: string; id: string }[]; to: string };
const read = (sql: Sql, p: Principal, after?: string) => feed(sql, Date.now(), p, after === undefined ? {} : { after }) as unknown as Frame;
const drafts = (f: Frame) => f.rows.filter((r) => r.kind === "draft");

describe("draft.set", () => {
  it("keeps a box's text for its author, in their feed alone", async () => {
    await withOrg((sql) => {
      seedThread(sql);
      expect(save(sql, A, T, "half a thought", 0)).toEqual({ rev: 1, text: "half a thought" });
      expect(save(sql, A, "new", "a new thread", 0)).toEqual({ rev: 1, text: "a new thread" });
      const mine = drafts(read(sql, A));
      expect(mine.map((r) => [r.id, r.text, r.rev, r.unsent])).toEqual([
        [T, "half a thought", 1, null],
        ["new", "a new thread", 1, null],
      ]);
      // Another member, an agent and the thread's own agent see none of it.
      expect(drafts(read(sql, B))).toEqual([]);
      expect(drafts(read(sql, agent))).toEqual([]);
      // Nothing of it is an op (an op is in the feed of everyone who sees the thread).
      expect(read(sql, B).rows.filter((r) => r.kind === "op")).toEqual([]);
    });
  });

  it("typed on what is there: the text replaces it; empty clears it, and the feed carries the change", async () => {
    await withOrg((sql) => {
      const r1 = save(sql, A, "new", "one", 0);
      const after = read(sql, A).to;
      const r2 = save(sql, A, "new", "one two", r1.rev);
      expect(r2).toEqual({ rev: 2, text: "one two" });
      expect(drafts(read(sql, A, after)).map((r) => r.text)).toEqual(["one two"]);
      expect(save(sql, A, "new", "", r2.rev)).toEqual({ rev: 3, text: "" });
      expect(drafts(read(sql, A)).map((r) => [r.text, r.rev])).toEqual([["", 3]]);
      // The same again changes nothing.
      const v = read(sql, A).to;
      expect(save(sql, A, "new", "", 3)).toEqual({ rev: 3, text: "" });
      expect(read(sql, A).to).toBe(v);
    });
  });

  it("two devices: an older revision's text is kept beside the newer, never dropped", async () => {
    await withOrg((sql) => {
      const r1 = save(sql, A, "new", "from the laptop", 0);
      const r2 = save(sql, A, "new", "from the phone", r1.rev);
      // The laptop, still on revision 1, saves what it typed since.
      expect(save(sql, A, "new", "from the laptop, more", r1.rev)).toEqual({ rev: r2.rev + 1, text: "from the phone\n\nfrom the laptop, more" });
    });
  });

  it("a box sent elsewhere is not brought back by a device on an older revision with nothing new", async () => {
    await withOrg((sql) => {
      const r1 = save(sql, A, T, "send me", 0);
      const sent = save(sql, A, T, "", r1.rev);
      // The old device's save of what it last had (it is a no-op on the device; the server holds too).
      expect(save(sql, A, T, "", r1.rev)).toEqual(sent);
    });
  });

  it("marks a text sent and not yet accepted; a later save clears the mark", async () => {
    await withOrg((sql) => {
      const r1 = save(sql, A, T, "on its way", 0, "tn_000000000001");
      expect(drafts(read(sql, A))[0]).toMatchObject({ text: "on its way", unsent: "tn_000000000001" });
      save(sql, A, T, "", r1.rev);
      expect(drafts(read(sql, A))[0]).toMatchObject({ text: "", unsent: null });
    });
  });

  it("refuses what is not a box, a text too long, or a bad base", async () => {
    await withOrg((sql) => {
      const bad = (args: Record<string, unknown>) => expect(send(sql, A, "draft.set", { box: "new", text: "x", base: 0, ...args })).toMatchObject({ error: { code: "invalid_request" } });
      bad({ box: "home" });
      bad({ box: "../x" });
      bad({ text: "x".repeat(100_001) });
      bad({ text: 3 });
      bad({ base: -1 });
      bad({ base: 1.5 });
      bad({ unsent: "nope" });
      expect(send(sql, agent, "draft.set", { box: "new", text: "x", base: 0 })).toMatchObject({ error: { code: "not_found" } });
    });
  });

  it("goes with its thread when the thread is deleted", async () => {
    await withOrg((sql) => {
      seedThread(sql);
      save(sql, A, T, "never sent", 0);
      const after = read(sql, A).to;
      expect(send(sql, A, "thread.delete", { sid: T })).not.toHaveProperty("error");
      expect(read(sql, A, after).gone).toContainEqual({ kind: "draft", id: T });
      expect(sql.exec("SELECT COUNT(*) AS c FROM draft")[0]).toEqual({ c: 0 });
    });
  });
});

describe("mergeDraft", () => {
  it("never chooses between two texts", () => {
    expect(mergeDraft(undefined, "a", 0)).toBe("a");
    expect(mergeDraft({ text: "a", rev: 2 }, "b", 2)).toBe("b");
    expect(mergeDraft({ text: "", rev: 3 }, "b", 1)).toBe("b");
    expect(mergeDraft({ text: "a", rev: 3 }, "", 1)).toBe("a");
    expect(mergeDraft({ text: "abc", rev: 3 }, "ab", 1)).toBe("abc");
    expect(mergeDraft({ text: "ab", rev: 3 }, "abc", 1)).toBe("abc");
    expect(mergeDraft({ text: "a", rev: 3 }, "b", 1)).toBe("a\n\nb");
  });
});
