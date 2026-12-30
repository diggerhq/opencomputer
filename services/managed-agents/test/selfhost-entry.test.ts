import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const KEY = "selfhost-test-key";
const call = (method: string, path: string) =>
  SELF.fetch(`https://gateway.test${path}`, { method, headers: { authorization: `Bearer ${KEY}` } });

describe("self-hosted gateway: GitHub on the dashboard", () => {
  it("has no GitHub App to hand out", async () => {
    const account = (env as unknown as { ACCOUNTS: DurableObjectNamespace }).ACCOUNTS.getByName("org_selfhost") as unknown as {
      getGitHubApp(): Promise<unknown>;
    };
    expect(await account.getGitHubApp()).toBeNull();
  });

  it("holds no connection a published bot could be given, and says so rather than failing", async () => {
    const account = (env as unknown as { ACCOUNTS: DurableObjectNamespace }).ACCOUNTS.getByName("org_selfhost") as unknown as {
      connectionsOfBots(bots: string[]): Promise<unknown>;
      giveConnectionToBot(give: unknown): Promise<unknown>;
      takeConnectionFromBot(bot: string, connectionId: string): Promise<unknown>;
    };
    expect(await account.connectionsOfBots(["cs_bot"])).toEqual({});
    expect(await account.giveConnectionToBot({ connectionId: "conn_1", owners: ["user_1"], bot: "cs_bot", grantedBy: "m_1" })).toBe("not_found");
    expect(await account.takeConnectionFromBot("cs_bot", "conn_1")).toBeUndefined();
  });

  it("answers GET /v1/github as not connected", async () => {
    const res = await call("GET", "/v1/github");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connections: [], app: null });
  });

  it("refuses connect with github_app_not_configured", async () => {
    const res = await call("POST", "/v1/github/connect");
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).toContain("github_app_not_configured");
  });

  it("answers the Connections page's other reads as empty", async () => {
    for (const path of ["/v1/connections", "/v1/agents"]) {
      const res = await call("GET", path);
      expect(res.status, path).toBe(200);
    }
    expect((await call("GET", `/v1/connections?connector=cn_${"a".repeat(32)}`)).status).toBe(404);
  });

  it("still answers other hosted routes 404", async () => {
    expect((await call("GET", "/v1/sessions")).status).toBe(404);
    expect((await call("POST", "/v1/github")).status).toBe(404);
  });
});
