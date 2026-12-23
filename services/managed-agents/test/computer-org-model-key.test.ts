import { describe, expect, it } from "vitest";

import {
  DEFAULT_FALLBACK_LIMIT_MS,
  type OrgFallbackRow,
  fallbackViews,
  last4,
  observedFallbackHealth,
  parseFallback,
  parseLabel,
  parseOrgModelKey,
  routeCredential,
  serving,
} from "../src/actors/computer/held-for-org/model-access/org-model-key.js";

/** The organization's Anthropic API key: what is accepted, what is shown, and which credential a route spends. */

const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-_WXYZ";

describe("parseOrgModelKey", () => {
  it("takes any sk-ant- key, trimmed: API keys under every prefix Anthropic issues", () => {
    for (const key of [
      KEY,
      "sk-ant-usr01-abcdefghijklmnopqrstuvwxyz0123456789",
      "sk-ant-oat01-abcdefghijklmnopqrstuvwxyz",
      "sk-ant-admin01-abcdefghijklmnopqrstuvwxyz",
    ]) {
      expect(parseOrgModelKey(key)).toBe(key);
    }
    expect(parseOrgModelKey(`  ${KEY}\n`)).toBe(KEY);
  });

  it("refuses what is not one, too short, too long or more than one token", () => {
    for (const raw of [
      undefined,
      null,
      7,
      "",
      "sk-or-v1-abcdefghijklmnopqrstuvwxyz",
      "sk-proj-abcdefghijklmnopqrstuvwxyz0123",
      "sk-ant-short",
      `sk-ant-${"a".repeat(401)}`,
      `${KEY} extra`,
      "sk-ant-api03-abcdefghij\u00e9klmnopqrstuvwxyz",
    ]) {
      expect(parseOrgModelKey(raw)).toBeNull();
    }
  });
});

describe("parseOrgModelKey: OpenAI", () => {
  const OPENAI = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789_-4H2K";

  it("takes any sk- key, trimmed: project, service-account, admin and legacy keys", () => {
    for (const key of [
      OPENAI,
      "sk-svcacct-abcdefghijklmnopqrstuvwxyz012345",
      "sk-admin-abcdefghijklmnopqrstuvwxyz0123",
      "sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD",
    ]) {
      expect(parseOrgModelKey(key, "openai")).toBe(key);
    }
    expect(parseOrgModelKey(`\t${OPENAI} \n`, "openai")).toBe(OPENAI);
  });

  it("refuses a ChatGPT login, a short key and anything that is not one token", () => {
    for (const raw of [
      undefined,
      "",
      "sk-short",
      "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl",
      '{"tokens":{"access_token":"x","refresh_token":"rt_abc"}}',
      `${OPENAI} extra`,
    ]) {
      expect(parseOrgModelKey(raw, "openai")).toBeNull();
    }
  });

  it("and the Anthropic check refuses an OpenAI key", () =>
    expect(parseOrgModelKey(OPENAI)).toBeNull());
});

describe("last4", () => {
  it("is the only part shown", () => expect(last4(KEY)).toBe("WXYZ"));
});

describe("routeCredential: the order a session's credential is chosen in", () => {
  const managed = { mode: "managed" };
  const sub = { mode: "profile" };

  it("a member's subscription wins, org fallback or not", () => {
    expect(routeCredential(sub, "subscription", "api_key")).toBe("personal_sub");
    expect(routeCredential(sub, "subscription", undefined)).toBe("personal_sub");
  });

  it("without a subscription, the organization's serving fallback, by kind", () => {
    for (const reason of ["no_subscription", "owner_not_member", "policy_off", undefined] as const) {
      expect(routeCredential(managed, reason, "api_key")).toBe("org_api_key");
      expect(routeCredential(managed, reason, "subscription")).toBe("org_subscription");
    }
  });

  it("without either, the platform fallback", () => {
    expect(routeCredential(managed, "no_subscription", undefined)).toBe("platform_fallback");
    expect(routeCredential(managed, undefined, undefined)).toBe("platform_fallback");
  });

  it("a Codex thread on the organization's OpenAI key names it, whatever the Anthropic fallbacks", () => {
    for (const kind of ["api_key", "subscription", undefined] as const)
      expect(routeCredential({ mode: "profile", profile: "openai-key" }, "no_subscription", kind)).toBe("org_api_key");
  });

  it("a refusal spends nothing", () => {
    expect(routeCredential({ mode: "refuse" }, "no_subscription", "api_key")).toBe("none");
  });
});

/** Work 164: an ordered list of fallbacks per provider, the first healthy one serving. */

const NOW = Date.parse("2026-12-09T12:00:00Z");
const row = (id: string, health: Partial<Pick<OrgFallbackRow, "limitedUntil" | "invalidAt">> = {}): OrgFallbackRow => ({
  id,
  provider: "anthropic",
  kind: "api_key",
  label: id,
  sealed: `sealed-${id}`,
  last4: "WXYZ",
  position: 1,
  addedBy: null,
  setAt: "2026-12-01T00:00:00.000Z",
  limitedUntil: null,
  invalidAt: null,
  ...health,
});

describe("serving and fallbackViews", () => {
  it("the first healthy one serves; a limited or rejected one above it is skipped", () => {
    const rows = [row("a", { limitedUntil: NOW + 60_000 }), row("b", { invalidAt: NOW - 1 }), row("c"), row("d")];
    expect(serving(rows, NOW)?.id).toBe("c");
    expect(fallbackViews(rows, NOW).map((v) => v.health)).toEqual(["limited", "invalid", "serving", "standby"]);
    expect(fallbackViews(rows, NOW)[0]!.limitedUntil).toBe(new Date(NOW + 60_000).toISOString());
  });

  it("a limit in the past is over: the first one serves again", () => {
    expect(serving([row("a", { limitedUntil: NOW - 1 }), row("b")], NOW)?.id).toBe("a");
  });

  it("all unhealthy: none serves", () => {
    expect(serving([row("a", { invalidAt: NOW }), row("b", { limitedUntil: NOW + 1 })], NOW)).toBeUndefined();
  });

  it("never shows the value, only the last four", () => {
    expect(JSON.stringify(fallbackViews([row("a")], NOW))).not.toContain("sealed");
  });
});

describe("parseFallback", () => {
  const OAT = "sk-ant-oat01-abcdefghijklmnopqrstuvwxyz";
  it("an Anthropic API key is any sk-ant- key but a subscription token", () => {
    expect(parseFallback("anthropic", "api_key", KEY)).toEqual({ ok: true, value: KEY });
    expect(parseFallback("anthropic", "api_key", OAT).ok).toBe(false);
  });
  it("a Claude subscription is a setup token", () => {
    expect(parseFallback("anthropic", "subscription", ` ${OAT} `)).toEqual({ ok: true, value: OAT });
    expect(parseFallback("anthropic", "subscription", KEY).ok).toBe(false);
  });
  it("Codex takes an OpenAI key, never a subscription", () => {
    expect(parseFallback("openai", "api_key", "sk-proj-abcdefghijklmnopqrstuvwxyz0123").ok).toBe(true);
    const refused = parseFallback("openai", "subscription", OAT);
    expect(refused.ok === false && refused.refusal.code).toBe("computer_org_fallback_kind");
  });
});

describe("parseLabel", () => {
  it("trims and collapses spaces; refuses empty, long or control characters", () => {
    expect(parseLabel("  Backup   key ")).toBe("Backup key");
    for (const raw of ["", "   ", "a".repeat(61), "bad\u0000name", 5]) expect(parseLabel(raw)).toBeNull();
  });
});

describe("observedFallbackHealth", () => {
  it("a 401 rejects it", () => {
    expect(observedFallbackHealth("api_key", { status: 401 }, NOW)).toEqual({ status: "invalid" });
  });
  it("a 429 on a key limits it until retry-after, else the latest reset, else a default", () => {
    expect(observedFallbackHealth("api_key", { status: 429, headers: { "retry-after": "30" } }, NOW)).toEqual({ status: "limited", until: NOW + 30_000 });
    const reset = "2026-12-09T12:10:00Z";
    expect(
      observedFallbackHealth("api_key", { status: 429, headers: { "anthropic-ratelimit-tokens-reset": reset, "anthropic-ratelimit-requests-reset": "2026-12-09T12:01:00Z" } }, NOW),
    ).toEqual({ status: "limited", until: Date.parse(reset) });
    expect(observedFallbackHealth("api_key", { status: 429 }, NOW)).toEqual({ status: "limited", until: NOW + DEFAULT_FALLBACK_LIMIT_MS });
  });
  it("a 429 on a subscription counts only when the seat's own limit is rejected", () => {
    expect(observedFallbackHealth("subscription", { status: 429, headers: {} }, NOW)).toBeUndefined();
    expect(observedFallbackHealth("subscription", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "retry-after": "60" } }, NOW)).toEqual({
      status: "limited",
      until: NOW + 60_000,
    });
  });
  it("anything else says nothing", () => {
    for (const status of [200, 400, 500, undefined]) expect(observedFallbackHealth("api_key", { status }, NOW)).toBeUndefined();
  });
});
