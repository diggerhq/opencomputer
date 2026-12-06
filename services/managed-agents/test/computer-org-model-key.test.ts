import { describe, expect, it } from "vitest";

import { last4, parseOrgModelKey, routeCredential } from "../src/actors/computer/held-for-org/model-access/org-model-key.js";

/** The organization's Anthropic API key: what is accepted, what is shown, and which credential a route spends. */

const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-_WXYZ";

describe("parseOrgModelKey", () => {
  it("takes an Anthropic API key, trimmed", () => {
    expect(parseOrgModelKey(KEY)).toBe(KEY);
    expect(parseOrgModelKey(`  ${KEY}\n`)).toBe(KEY);
  });

  it("refuses anything else, a subscription token included", () => {
    for (const raw of [undefined, null, 7, "", "sk-or-v1-abcdefghijklmnopqrstuvwxyz", "sk-ant-oat01-abcdefghijklmnopqrstuvwxyz", "sk-ant-api03-short", `${KEY} extra`]) {
      expect(parseOrgModelKey(raw)).toBeNull();
    }
  });
});

describe("last4", () => {
  it("is the only part shown", () => expect(last4(KEY)).toBe("WXYZ"));
});

describe("routeCredential: the order a session's credential is chosen in", () => {
  const managed = { mode: "managed" };
  const sub = { mode: "profile" };

  it("a member's subscription wins, org key or not", () => {
    expect(routeCredential(sub, "subscription", true)).toBe("personal_sub");
    expect(routeCredential(sub, "subscription", false)).toBe("personal_sub");
  });

  it("without a subscription, the organization's key when one is set", () => {
    for (const reason of ["no_subscription", "owner_not_member", "policy_off", undefined] as const) {
      expect(routeCredential(managed, reason, true)).toBe("org_api_key");
    }
  });

  it("without either, the platform fallback", () => {
    expect(routeCredential(managed, "no_subscription", false)).toBe("platform_fallback");
    expect(routeCredential(managed, undefined, false)).toBe("platform_fallback");
  });

  it("a refusal spends nothing", () => {
    expect(routeCredential({ mode: "refuse" }, "no_subscription", true)).toBe("none");
  });
});
