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

  it("uses a personal Codex backup before workspace access", async () => {
    for (const health of ["limited", "invalid"] as const) {
      expect(await fallbackOf(access("codex", health, { nextAvailable: true }), "openai")).toBe("personal");
      expect(await fallbackOf(access("codex", health), "openai")).toBe("organization");
    }
  });

  it("a ChatGPT seat reaches credits only at its limit", async () => {
    expect(await fallbackOf(access("codex", "limited"))).toBe("credits");
    expect(await fallbackOf(access("codex", "invalid"))).toBe("none");
    expect(await fallbackOf(access("codex", "invalid"), "anthropic")).toBe("none");
    expect(await fallbackOf(access("codex", "invalid"), "openai")).toBe("organization");
  });
});
