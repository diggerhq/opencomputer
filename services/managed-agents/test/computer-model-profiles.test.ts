import { describe, expect, it } from "vitest";

import { harnessOnProfile, helloProfiles, profileHarnesses } from "../src/actors/computer/held-for-org/model-access/harnesses.js";
import { noModelAccess } from "../src/actors/computer/held-for-org/model-access/model-access.js";
import { CHATGPT_PROFILE, NO_MODEL_CREDENTIAL, OPENAI_KEY_PROFILE, chatgptFallbackKey, freePlanRefusal, listsProfile, managedModelRoute, modelKey, orgClaudeRoute, orgCodexRoute } from "../src/actors/computer/held-for-org/model-access/model-key.js";
import type { ModelProfile } from "../src/host-protocol/model.js";

/**
 * Work 097, protocol 5 (design C2 and C8): a model route names a profile of
 * the host's model proxy and carries its variables. The pure parts: the
 * `key` hash, the managed route, and what a hello's profiles say.
 */

const profile = (name: string, ...harnesses: string[]): ModelProfile => ({ name, vars: ["token"], harness: Object.fromEntries(harnesses.map((h) => [h, {}])) });
const LISTED = [profile("anthropic-key", "claude"), profile("openrouter", "claude"), profile("openai-key", "codex")];

describe("modelKey", () => {
  it("is the first 16 hex digits of sha256 over the profile and its variables in name order, joined by NUL", async () => {
    // printf 'openrouter\0token=sk-or-test' | sha256sum
    expect(await modelKey("openrouter", { token: "sk-or-test" })).toBe("427939d396f90454");
    // printf 'p\0a=1\0b=2' | sha256sum
    expect(await modelKey("p", { b: "2", a: "1" })).toBe("c79bd378f5b5e1f1");
  });

  it("differs by profile and by value", async () => {
    const key = await modelKey("openrouter", { token: "sk-or-test" });
    expect(await modelKey("anthropic-key", { token: "sk-or-test" })).not.toBe(key);
    expect(await modelKey("openrouter", { token: "sk-or-other" })).not.toBe(key);
  });
});

describe("managedModelRoute", () => {
  const env = { COMPUTER_ANTHROPIC_API_KEY: "sk-ant-shared" };

  it("routes the organization's key on `openrouter`", async () => {
    expect(await managedModelRoute("sk-or-org", env, LISTED)).toEqual({
      route: { mode: "profile", profile: "openrouter", vars: { token: "sk-or-org" }, key: await modelKey("openrouter", { token: "sk-or-org" }) },
      fallback: false,
    });
  });

  it("falls back to the shared key on `anthropic-key`", async () => {
    expect(await managedModelRoute(null, env, LISTED)).toEqual({
      route: { mode: "profile", profile: "anthropic-key", vars: { token: "sk-ant-shared" }, key: await modelKey("anthropic-key", { token: "sk-ant-shared" }) },
      fallback: true,
    });
  });

  it("refuses a free organization, with its key or the shared one, and says how to go on", async () => {
    const free = { origin: "https://app.example" };
    for (const key of ["sk-or-org", null]) {
      expect(await managedModelRoute(key, env, LISTED, free)).toEqual({ route: { mode: "refuse", reason: freePlanRefusal(free.origin) }, fallback: false });
    }
    expect(freePlanRefusal(free.origin)).toContain("https://app.example/billing");
  });

  it("refuses, in the backend's words, a profile the host's hello does not list", async () => {
    expect(await managedModelRoute("sk-or-org", env, [profile("anthropic-key", "claude")])).toEqual({
      route: { mode: "refuse", reason: "This computer has no model profile `openrouter`." },
      fallback: false,
    });
    expect((await managedModelRoute(null, env, [])).route).toEqual({ mode: "refuse", reason: "This computer has no model profile `anthropic-key`." });
  });

  it("leaves the answer to a host whose hello never listed any profile", async () => {
    expect((await managedModelRoute("sk-or-org", env, undefined)).route).toMatchObject({ mode: "profile", profile: "openrouter" });
    expect(listsProfile(undefined, "openrouter")).toBe(true);
    expect(listsProfile([], "openrouter")).toBe(false);
  });

  it("routes a self-hosted organization's Anthropic key or Claude subscription token on its own profile", async () => {
    expect((await managedModelRoute("sk-ant-api03-org", env, undefined)).route).toMatchObject({ mode: "profile", profile: "anthropic-key", vars: { token: "sk-ant-api03-org" } });
    expect((await managedModelRoute("sk-ant-oat01-org", env, undefined)).route).toMatchObject({ mode: "profile", profile: "claude-oauth", vars: { token: "sk-ant-oat01-org" } });
  });

  it("routes the organization's own Anthropic API key first, over its OpenRouter key, the shared key and the free-plan refusal", async () => {
    const org = "sk-ant-api03-own";
    const expected = {
      route: { mode: "profile", profile: "anthropic-key", vars: { token: org }, key: await modelKey("anthropic-key", { token: org }) },
      fallback: false,
    };
    expect(await managedModelRoute("sk-or-org", env, LISTED, undefined, org)).toEqual(expected);
    expect(await managedModelRoute(null, env, LISTED, undefined, org)).toEqual(expected);
    expect(await managedModelRoute("sk-or-org", env, LISTED, { origin: "https://app.example" }, org)).toEqual(expected);
    // Without one: what it was before.
    expect(await managedModelRoute("sk-or-org", env, LISTED, undefined, null)).toEqual(await managedModelRoute("sk-or-org", env, LISTED));
  });

  it("refuses when there is no managed credential at all", async () => {
    expect(await managedModelRoute(null, {}, LISTED)).toEqual({ route: { mode: "refuse", reason: NO_MODEL_CREDENTIAL }, fallback: true });
  });
});

describe("orgCodexRoute: the organization's OpenAI key for Codex threads", () => {
  const KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz0123";

  it("routes it on the host's `openai-key` profile", async () => {
    expect(await orgCodexRoute([profile("anthropic-key", "claude"), profile(OPENAI_KEY_PROFILE, "codex")], KEY)).toEqual({
      mode: "profile",
      profile: OPENAI_KEY_PROFILE,
      vars: { token: KEY },
      key: await modelKey(OPENAI_KEY_PROFILE, { token: KEY }),
    });
  });

  it("is nothing without a key, or on a host that does not list the profile: the thread keeps its old order", async () => {
    expect(await orgCodexRoute([profile(OPENAI_KEY_PROFILE, "codex")], null)).toBeUndefined();
    expect(await orgCodexRoute([profile("anthropic-key", "claude")], KEY)).toBeUndefined();
    expect(await orgCodexRoute(undefined, KEY)).toBeUndefined();
  });

  it("routes a ChatGPT login on the hosted `chatgpt` profile, under a key that outlives its refreshes", async () => {
    const login = { id: "fb_0123456789abcdef", token: "chatgpt-access", accountId: "acct_1" };
    const route = await orgCodexRoute([profile(OPENAI_KEY_PROFILE, "codex"), profile(CHATGPT_PROFILE, "codex")], login);
    expect(route).toEqual({ mode: "profile", profile: CHATGPT_PROFILE, vars: { token: "chatgpt-access", accountId: "acct_1" }, key: await chatgptFallbackKey(login.id) });
    expect(await orgCodexRoute([profile(CHATGPT_PROFILE, "codex")], { ...login, token: "refreshed" })).toMatchObject({ vars: { token: "refreshed" }, key: await chatgptFallbackKey(login.id) });
    // A host without the profile (the public build's) takes no ChatGPT login.
    expect(await orgCodexRoute([profile(OPENAI_KEY_PROFILE, "codex")], login)).toBeUndefined();
    expect(await orgCodexRoute(undefined, login)).toBeUndefined();
  });
});

describe("a hello's profiles", () => {
  it("keeps the well-formed ones, and only their protocol fields", () => {
    expect(helloProfiles(undefined)).toBeUndefined();
    expect(helloProfiles("openrouter")).toBeUndefined();
    expect(helloProfiles([])).toEqual([]);
    expect(
      helloProfiles([
        { name: "openrouter", vars: ["token"], harness: { claude: { baseUrl: "http://proxy" } }, extra: 1 },
        { name: "no-vars", harness: {} },
        { name: 7, vars: [], harness: {} },
        { name: "vars-not-strings", vars: [1], harness: {} },
        { name: "harness-not-an-object", vars: [], harness: [] },
        null,
      ]),
    ).toEqual([{ name: "openrouter", vars: ["token"], harness: { claude: { baseUrl: "http://proxy" } } }]);
    expect(helloProfiles(Array.from({ length: 40 }, (_, i) => profile(`p${i}`, "claude")))).toHaveLength(32);
  });

  it("say which harnesses the computer can run: the default one, and those a profile serves", () => {
    expect(profileHarnesses([])).toEqual(["claude"]);
    expect(profileHarnesses([profile("openrouter", "claude")])).toEqual(["claude"]);
    expect(profileHarnesses(LISTED)).toEqual(["claude", "codex"]);
  });

  it("say which harness a session on a profile runs", () => {
    expect(harnessOnProfile(LISTED, "openrouter", "claude")).toBe("claude");
    expect(harnessOnProfile(LISTED, "openai-key", "codex")).toBe("codex");
    // A profile that does not serve the wanted harness: the one it serves.
    expect(harnessOnProfile(LISTED, "openrouter", "codex")).toBe("claude");
    expect(harnessOnProfile(LISTED, "openai-key", "claude")).toBe("codex");
    // A profile the host did not list, or a host that listed none: the wanted one.
    expect(harnessOnProfile(LISTED, "unknown", "codex")).toBe("codex");
    expect(harnessOnProfile(undefined, "openrouter", "codex")).toBe("codex");
  });
});

describe("noModelAccess at protocol 5", () => {
  it("gives no session a route of its own (each runs on the host's `models`), and ignores what the host observed", async () => {
    const access = noModelAccess();
    expect(await access.models.forDelivery({ key: "T:C:1", ownerId: "U1" }, "U1")).toEqual({ route: { mode: "managed" }, reason: "no_subscription" });
    expect(await access.models.observed?.({ sessionKey: "T:C:1", key: "k", profile: "openrouter", status: 401 })).toBeUndefined();
    expect(access.models.responded?.({ id: "r1", status: 200 })).toBeUndefined();
    access.models.bound("T:C:1", "profile", "k", "openrouter");
  });
});

describe("orgClaudeRoute: the organization's Anthropic key alone, for `!claude fallback none`", () => {
  const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123";

  it("routes it on the shared key's profile, as the managed route does", async () => {
    const route = await orgClaudeRoute(LISTED, KEY);
    expect(route).toEqual({ mode: "profile", profile: "anthropic-key", vars: { token: KEY }, key: await modelKey("anthropic-key", { token: KEY }) });
    expect(route).toEqual((await managedModelRoute(null, { COMPUTER_ANTHROPIC_API_KEY: "sk-ant-api03-platformplatformplatform" }, LISTED, undefined, KEY)).route);
  });

  it("is nothing without a key: never the platform's models", async () => {
    expect(await orgClaudeRoute(LISTED, null)).toBeUndefined();
  });
});
