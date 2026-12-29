import { describe, expect, it } from "vitest";
import { memberSubscription } from "../src/actors/computer/held-for-org/model-access/api-session-route.js";
import type { AgentHealth, AgentView, ModelAccess, ModelFallback } from "../src/actors/computer/held-for-org/model-access/model-access.js";

const access = (provider: "claude" | "codex", health: AgentHealth, o: { nextAvailable?: boolean; choice?: AgentView["choice"]; fallback?: ModelFallback } = {}) =>
  ({
    agents: { view: () => ({ choice: o.choice ?? null, subscription: { provider, health, plans: [{active: o.nextAvailable, label: "Second"}], setAt: "", ...(health === "limited" ? { limitedUntil: "2026-12-30T03:00:00.000Z" } : {}) } }) },
    models: { ...(o.fallback ? { policy: () => ({ fallback: o.fallback }) } : {}) },
  }) as unknown as ModelAccess;
const org = (...have: string[]) => async (p: string) => have.includes(p);
const fallbackOf = async (a: ModelAccess, ...have: string[]) => (await memberSubscription(a, "user_1", org(...have)))?.fallback;

describe("memberSubscription", () => {
  it("gives the seat's health, reset time and what serves meanwhile", async () => {
    expect(await memberSubscription(access("claude", "limited"), "user_1", org())).toEqual({
      provider: "claude", health: "limited", limitedUntil: "2026-12-30T03:00:00.000Z", fallback: "credits",
    });
  });

  it("a Claude seat falls back to the organization's own, then credits unless the policy keeps them out", async () => {
    expect(await fallbackOf(access("claude", "limited"), "anthropic")).toBe("organization");
    expect(await fallbackOf(access("claude", "invalid", { fallback: "managed" }))).toBe("credits");
    expect(await fallbackOf(access("claude", "limited", { fallback: "none" }))).toBe("none");
    expect(await fallbackOf(access("claude", "limited", { fallback: "none" }), "anthropic")).toBe("organization");
  });

  it("reports the next available plan before the workspace, and the workspace when both plans hit a limit", async () => {
    expect(await fallbackOf(access("claude", "limited", { nextAvailable: true }), "anthropic")).toBe("personal");
    expect(await fallbackOf(access("claude", "limited", { nextAvailable: false }), "anthropic")).toBe("organization");
  });

  it("a ChatGPT seat reaches credits only at its limit", async () => {
    expect(await fallbackOf(access("codex", "limited"))).toBe("credits");
    expect(await fallbackOf(access("codex", "invalid"))).toBe("none");
    expect(await fallbackOf(access("codex", "invalid"), "anthropic")).toBe("none");
    expect(await fallbackOf(access("codex", "invalid"), "openai")).toBe("organization");
  });

  it("is null for someone who chose credits", async () => {
    expect(await memberSubscription(access("claude", "limited", { choice: "credits" }), "user_1", org())).toBeNull();
  });
});
