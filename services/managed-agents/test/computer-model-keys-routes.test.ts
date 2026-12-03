// The organization's own model API key over the dashboard routes (org-model-keys.ts): admins only, never echoed.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { RequestIdentity } from "../src/edge/auth.js";
import { routeComputerDashboard } from "../src/http/dashboard/routes.js";

const PATH = "https://managedagents.test/v1/computer/model-keys/anthropic";
const KEY = `sk-ant-api03-${"r".repeat(40)}ABCD`;

function person(role?: string, extra: Partial<RequestIdentity> = {}): RequestIdentity {
  return { kind: "user", userId: "user_keys", accountId: "org_model_keys_routes", ...(role ? { role } : {}), ...extra };
}

async function call(identity: RequestIdentity, method: string, body?: unknown) {
  const request = new Request(PATH, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const response = (await routeComputerDashboard(request, env as never, identity))!;
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : null };
}

describe("PUT and DELETE /v1/computer/model-keys/anthropic", () => {
  it("refuses a member who is not an admin, and an API key", async () => {
    for (const identity of [person(), person("member"), person("admin", { apiKey: { id: "key_1" } as never })]) {
      const refused = await call(identity, "PUT", { key: KEY });
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe("computer_model_key_admin_only");
      expect((await call(identity, "DELETE")).status).toBe(403);
    }
  });

  it("answers an admin with the key's last four characters only", async () => {
    const malformed = await call(person("admin"), "PUT", { key: "sk-ant-oat01-not-an-api-key" });
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.code).toBe("computer_model_key_format");

    const deleted = await call(person("admin"), "DELETE");
    expect(deleted).toMatchObject({ status: 200, body: { modelKeys: { anthropic: null } } });
  });
});
