import { describe, expect, it } from "vitest";

import {
  last4,
  parseOrgModelKey,
  routeCredential,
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

  it("a member's subscription wins, org key or not", () => {
    expect(routeCredential(sub, "subscription", true)).toBe("personal_sub");
    expect(routeCredential(sub, "subscription", false)).toBe("personal_sub");
  });

  it("without a subscription, the organization's key when one is set", () => {
    for (const reason of [
      "no_subscription",
      "owner_not_member",
      "policy_off",
      undefined,
    ] as const) {
      expect(routeCredential(managed, reason, true)).toBe("org_api_key");
    }
  });

  it("without either, the platform fallback", () => {
    expect(routeCredential(managed, "no_subscription", false)).toBe(
      "platform_fallback",
    );
    expect(routeCredential(managed, undefined, false)).toBe(
      "platform_fallback",
    );
  });

  it("a Codex thread on the organization's OpenAI key names it, whatever the Anthropic key", () => {
    for (const set of [true, false])
      expect(
        routeCredential(
          { mode: "profile", profile: "openai-key" },
          "no_subscription",
          set,
        ),
      ).toBe("org_api_key");
  });

  it("a refusal spends nothing", () => {
    expect(routeCredential({ mode: "refuse" }, "no_subscription", true)).toBe(
      "none",
    );
  });
});
