import { describe, expect, it } from "vitest";

import {
  DEFAULT_FALLBACK_LIMIT_MS,
  type OrgFallbackRow,
  chatgptValue,
  fallbackViews,
  last4,
  observedFallbackHealth,
  parseFallback,
  parseChatgptValue,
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

  it("a Codex thread on the organization's ChatGPT login is an organization subscription", () => {
    expect(routeCredential({ mode: "profile", profile: "chatgpt" }, "no_subscription", undefined)).toBe("org_subscription");
    // The owner's own ChatGPT seat is theirs.
    expect(routeCredential({ mode: "profile", profile: "chatgpt" }, "subscription", undefined)).toBe("personal_sub");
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
  it("Codex takes a pasted OpenAI key; a ChatGPT subscription comes by a connect code, never pasted", () => {
    expect(parseFallback("openai", "api_key", "sk-proj-abcdefghijklmnopqrstuvwxyz0123").ok).toBe(true);
    const refused = parseFallback("openai", "subscription", OAT);
    expect(refused.ok === false && refused.refusal.code).toBe("computer_org_fallback_kind");
    expect(refused.ok === false && refused.refusal.message).toContain("model connect codex");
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
  it("on a ChatGPT login, a 401 asks for a refresh and every 429 is its own", () => {
    expect(observedFallbackHealth("subscription", { status: 401 }, NOW, "openai")).toEqual({ status: "refresh" });
    expect(observedFallbackHealth("subscription", { status: 429, headers: { "retry-after": "90" } }, NOW, "openai")).toEqual({ status: "limited", until: NOW + 90_000 });
    expect(observedFallbackHealth("subscription", { status: 429 }, NOW, "openai")).toEqual({ status: "limited", until: NOW + DEFAULT_FALLBACK_LIMIT_MS });
    // Its body names when a usage limit resets (a weekly one, days away), later than any header says.
    const weekly = NOW + 6 * 86_400_000;
    const body = (error: object) => JSON.stringify({ type: "error", status: 429, error: { type: "usage_limit_reached", plan_type: "pro", ...error } });
    expect(observedFallbackHealth("subscription", { status: 429, body: body({ resets_at: weekly / 1000 }) }, NOW, "openai")).toEqual({ status: "limited", until: weekly });
    expect(observedFallbackHealth("subscription", { status: 429, headers: { "retry-after": "90" }, body: body({ resets_at: weekly / 1000 }) }, NOW, "openai")).toEqual({ status: "limited", until: weekly });
    expect(observedFallbackHealth("subscription", { status: 429, body: body({ resets_in_seconds: 7200 }) }, NOW, "openai")).toEqual({ status: "limited", until: NOW + 7_200_000 });
    // A reset already past, or a body cut short, falls back to the headers.
    expect(observedFallbackHealth("subscription", { status: 429, body: body({ resets_at: NOW / 1000 - 60 }) }, NOW, "openai")).toEqual({ status: "limited", until: NOW + DEFAULT_FALLBACK_LIMIT_MS });
    expect(observedFallbackHealth("subscription", { status: 429, body: body({ resets_at: weekly / 1000 }).slice(0, 40) }, NOW, "openai")).toEqual({ status: "limited", until: NOW + DEFAULT_FALLBACK_LIMIT_MS });
    // An Anthropic key's body is not read.
    expect(observedFallbackHealth("api_key", { status: 429, body: body({ resets_at: weekly / 1000 }) }, NOW)).toEqual({ status: "limited", until: NOW + DEFAULT_FALLBACK_LIMIT_MS });
    // An OpenAI key's 401 is still final.
    expect(observedFallbackHealth("api_key", { status: 401 }, NOW, "openai")).toEqual({ status: "invalid" });
  });
});

describe("a ChatGPT login's sealed value", () => {
  const tokens = { accessToken: "at-1", refreshToken: "rt-1", accountId: "acct_123-AB", expiresAt: NOW + 3_600_000 };
  it("round-trips", () => {
    expect(parseChatgptValue(chatgptValue(tokens))).toEqual(tokens);
  });
  it("is refused without both tokens or with an account id that is not one", () => {
    expect(parseChatgptValue(chatgptValue({ ...tokens, refreshToken: "" }))).toBeNull();
    expect(parseChatgptValue(chatgptValue({ ...tokens, accountId: "a\r\nX-Injected: 1" }))).toBeNull();
    expect(parseChatgptValue("sk-proj-not-json")).toBeNull();
  });
});
