import { expect, it } from "vitest";
import { hmacSha256Hex } from "../src/edge/runtime-usage.js";
import { MEMBERS_PATH, membersAmong } from "../src/actors/org/members.js";

/** The gateway's half of a signed call whose other half is the edge's (api-edge `index.test.ts`): who is let in rests on it. */
const env = { OPENCOMPUTER_APP_URL: "https://app.example.dev/", OC_MANAGED_CRED_HMAC_SECRET: "secret" };

it("asks the edge who is a member with a signed request, and never takes silence for a yes", async () => {
  let seen: Request | undefined;
  const answers = (reply: () => Response) => (async (input: URL, init: RequestInit) => ((seen = new Request(input, init)), reply())) as unknown as typeof fetch;
  expect(await membersAmong(env, "org-1", ["usr_a", "usr_b"], answers(() => Response.json({ members: ["usr_a"] })))).toEqual(["usr_a"]);
  expect(new URL(seen!.url).pathname).toBe(MEMBERS_PATH);
  const body = await seen!.text();
  expect(JSON.parse(body)).toEqual({ org_id: "org-1", members: ["usr_a", "usr_b"] });
  expect(seen!.headers.get("X-Signature")).toBe(await hmacSha256Hex("secret", `${seen!.headers.get("X-Timestamp")}.${body}`));
  await expect(membersAmong(env, "org-1", ["usr_a"], answers(() => Response.json({ members: ["usr_a"] }, { status: 404 })))).rejects.toThrow();
  await expect(membersAmong(env, "org-1", ["usr_a"], answers(() => Response.json({})))).rejects.toThrow();
  // A gateway of one's own has no edge.
  expect(await membersAmong({}, "org-1", ["usr_a"])).toBeNull();
});
