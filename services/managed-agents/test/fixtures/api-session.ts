import { env } from "cloudflare:test";

import type { RequestIdentity } from "../../src/edge/auth.js";
import { routeComputerApi } from "../../src/http/api/dispatch.js";
import { memberId } from "../../src/ids/session-ids.js";

/** A session a person makes with their API key, through the session API's own route: its id. */
export async function apiSessionOf(org: string, userId: string, settings: { model?: string } = {}): Promise<string> {
  const subject = await memberId(userId);
  const identity = {
    kind: "user", userId, accountId: org, organizationId: org,
    ocPrincipal: { org, subject, kind: "key", via: "api", scopes: ["sessions:read", "sessions:write"], audiences: ["org", `member:${subject}`], admin: false, credential: { id: "key_1", expiresAt: null } },
  } as RequestIdentity;
  const request = new Request("https://managedagents.test/v1/computer/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: "Hello", ...settings }),
  });
  const unused = { computerApi: () => Promise.reject(new Error("the session API is asked of the Org")) };
  const response = await routeComputerApi(request, env as never, identity, org, unused as never, "/sessions");
  const body = await response.json<any>();
  if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(body)}`);
  return body.session.id;
}
