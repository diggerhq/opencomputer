import { describe, expect, it } from "vitest";
import { cleanToken, orgCampaign, orgPromo } from "./funnel_attribution";

describe("campaign and promo tokens", () => {
  it("trims and drops empty or non-string values", () => {
    expect(cleanToken("  launch  ")).toBe("launch");
    expect(cleanToken("a".repeat(150))!.length).toBe(100);
    expect(cleanToken("  ")).toBeUndefined();
    expect(cleanToken(12)).toBeUndefined();
    expect(cleanToken("bad\u0000id")).toBe("badid");
  });

  it("reads the signup campaign and the open promo, and treats a missing table as absent", async () => {
    const db = {
      prepare(sql: string) {
        return {
          bind() {
            return {
              first: async () => {
                if (sql.includes("owner_user_id")) return { owner_user_id: "user_1" };
                if (sql.includes("utm_campaign")) return { utm_campaign: "launch-oct" };
                if (sql.includes("promo_claims")) return { promo_id: "bfcm2026" };
                return null;
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    expect(await orgCampaign(db, "org_1", "user_9")).toBe("launch-oct");
    expect(await orgCampaign(db, "org_1")).toBe("launch-oct");
    expect(await orgPromo(db, "org_1")).toBe("bfcm2026");

    const down = {
      prepare() {
        return { bind: () => ({ first: async () => { throw new Error("no such table"); } }) };
      },
    } as unknown as D1Database;
    expect(await orgCampaign(down, "org_1", "user_1")).toBeUndefined();
    expect(await orgPromo(down, "org_1")).toBeUndefined();
  });
});
