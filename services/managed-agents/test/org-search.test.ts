import { describe, expect, it } from "vitest";
import type { Sql } from "../src/durable/sql.js";
import { rank, refWords, wordsOf } from "../src/actors/org/match.js";
import { search } from "../src/actors/org/work.js";
import { member, seedThread, withOrg } from "./org.test.js";

/** `GET /work/search` (work 193): what it finds, in what order, and for whom. */

const id = (n: number) => `cs_${String(n).padStart(16, "0")}`;
const named = (sql: Sql, n: number, title: string, over: { at?: number; former?: string[]; audience?: string } = {}) => {
  seedThread(sql, id(n), "usr_a");
  sql.exec("UPDATE session SET title = ?, last_active_at = ?, former_titles = ?, audience = ? WHERE id = ?", title, over.at ?? n, JSON.stringify(over.former ?? []), over.audience ?? "org", id(n));
};
const made = (sql: Sql, n: number, thread: number, kind: string, ref: string, title: string | null) =>
  sql.exec("INSERT INTO result (id, session_id, kind, ref, title, state_at, version, audience) VALUES (?, ?, ?, ?, ?, ?, 1, 'org')", `res_${n}`, id(thread), kind, ref, title, n);
const find = (sql: Sql, q: string, limit?: number, who = "usr_a") => search(sql, member(who), { q, ...(limit ? { limit } : {}) }).rows.map((r) => (r as { id: string }).id);

describe("search", () => {
  it("finds names in any case, script and accent", async () => {
    await withOrg("search-fold", (sql) => {
      named(sql, 1, "Биллинг и счета");
      named(sql, 2, "École café menu");
      expect(find(sql, "биллинг")).toEqual([id(1)]);
      expect(find(sql, "ecole CAFÉ")).toEqual([id(2)]);
    });
  });

  it("takes the characters LIKE reads as patterns as they are", async () => {
    await withOrg("search-chars", (sql) => {
      named(sql, 1, "Save 100% of snake_case");
      named(sql, 2, "Save 1000 of snakes case");
      expect(find(sql, "100%")).toEqual([id(1)]);
      expect(find(sql, "snake_case")).toEqual([id(1)]);
      expect(find(sql, "'; --")).toEqual([]);
      expect(find(sql, "  ")).toEqual([]);
    });
  });

  it("puts the better match first, then the newer, and former names last", async () => {
    await withOrg("search-rank", (sql) => {
      named(sql, 1, "Billing");
      named(sql, 2, "Billing page");
      named(sql, 3, "Fix the billing page");
      named(sql, 4, "Rebilling rules");
      named(sql, 5, "Invoices", { former: ["Billing"] });
      named(sql, 6, "Billing copy");
      expect(find(sql, "billing")).toEqual([1, 6, 2, 3, 4, 5].map(id));
    });
  });

  it("finds a result by its title, its number and its path, and threads do not crowd it out", async () => {
    await withOrg("search-made", (sql) => {
      for (let n = 1; n <= 5; n++) named(sql, n, `Cache ${n}`);
      made(sql, 1, 1, "pr", "https://github.com/acme/app/pull/318", "Key the cache on the lockfile");
      made(sql, 2, 1, "file", "docs/cost-report.md", null);
      expect(find(sql, "cache", 2)).toEqual([id(5), id(4), "res_1"]);
      for (const q of ["#318", "app #318", "app#318"]) expect(find(sql, q)).toEqual(["res_1"]);
      expect(find(sql, "cost-report")).toEqual(["res_2"]);
      // Every pull request is on GitHub: its host says nothing about it.
      expect(find(sql, "github")).toEqual([]);
    });
  });

  it("shows only what the reader may see, however much it may not", async () => {
    await withOrg("search-access", (sql) => {
      named(sql, 1, "Plan the launch");
      for (let n = 2; n <= 520; n++) named(sql, n, "Plan", { audience: "member:usr_a" });
      made(sql, 1, 2, "file", "plan.md", "Plan");
      expect(find(sql, "plan", undefined, "usr_b")).toEqual([id(1)]);
      expect(find(sql, "plan")).toHaveLength(51);
    });
  });
});

describe("rank", () => {
  it("wants every word, in the name or what it is also known by", () => {
    expect(rank(wordsOf("page billing"), "Billing page")).toBe(2);
    expect(rank(wordsOf("page stripe"), "Billing page")).toBeNull();
    expect(rank(wordsOf("page stripe"), "Billing page", "Stripe")).toBe(4);
  });
  it("names a pull request by repository and number", () => {
    expect(refWords("pr", "https://github.com/acme/app/pull/318")).toBe("app #318 app#318");
  });
});
