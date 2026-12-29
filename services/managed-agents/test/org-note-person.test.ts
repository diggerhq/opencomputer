import { env, runInDurableObject, SELF } from "cloudflare:test";
import { SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import type { Principal } from "../src/auth/principal.js";
import { NO_USER, type RequestIdentity } from "../src/edge/auth.js";
import { notePerson } from "../src/http/api/dispatch.js";
import { memberId } from "../src/ids/session-ids.js";

/**
 * Who is behind a member id nothing inverts, told to the organization's Computer before what they ask for. Permissions:
 * a grant for a person reaches their sessions by it alone.
 */

const KEY_ONLY = "6f0c2a4e-1111-4222-8333-444455556666"; // No WorkOS id.
const DASHBOARD = "user_01J9Z8Y7X6W5V4T3S2R1Q0P9N8";

const principal = (org: string, subject: string, kind: Principal["kind"]): Principal => ({
  org, subject, kind, via: kind === "agent" ? "agent" : "api", scopes: ["sessions:read", "sessions:write"], audiences: ["org"], admin: false,
  credential: { id: "key_1", expiresAt: null }, ...(kind === "agent" ? { session: subject } : {}),
});
const asking = async (org: string, userId: string, kind: Principal["kind"] = "key"): Promise<RequestIdentity> => ({
  kind: "user", accountId: org, userId, ocPrincipal: principal(org, kind === "agent" ? "cs_0000000000000d01" : await memberId(userId), kind),
});
const told = (answer: () => Promise<void> = async () => {}) => {
  const tell = vi.fn(answer);
  return { tell, env: { COMPUTERS: { getByName: () => ({ notePerson: tell }) } } as never };
};

describe("a person the Computer cannot name from their member id", () => {
  it("is told to it once per isolate, for each organization", async () => {
    const { tell, env } = told();
    for (const org of ["note-a", "note-a", "note-b"]) await notePerson(env, await asking(org, KEY_ONLY), org);
    expect(tell.mock.calls).toEqual([["note-a", KEY_ONLY], ["note-b", KEY_ONLY]]);
  });

  it("is nobody for a session's own key, a key without its creator, a dashboard person and a request without a principal", async () => {
    const { tell, env } = told();
    const org = "note-skipped";
    await notePerson(env, await asking(org, "computer", "agent"), org);
    await notePerson(env, await asking(org, NO_USER), org);
    await notePerson(env, await asking(org, DASHBOARD, "member"), org);
    await notePerson(env, { kind: "user", accountId: org, userId: KEY_ONLY }, org);
    expect(tell).not.toHaveBeenCalled();
  });

  it("goes on when the Computer fails or hangs, and tells it again on the next call", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    let answer: () => Promise<void> = async () => { throw new Error("down"); };
    const { tell, env } = told(() => answer());
    const who = await asking("note-down", KEY_ONLY);
    await notePerson(env, who, "note-down");
    answer = () => new Promise(() => {});
    const from = Date.now();
    await notePerson(env, who, "note-down");
    expect(Date.now() - from).toBeLessThan(3_000);
    answer = async () => {};
    await notePerson(env, who, "note-down");
    await notePerson(env, who, "note-down");
    expect(tell).toHaveBeenCalledTimes(3);
    expect(warned.mock.calls.filter(([line]) => String(line).includes("computer.person_not_noted"))).toHaveLength(2);
    warned.mockRestore();
  });

  it("is told by a connector call too, for whose sessions are from before", async () => {
    const org = "note-connector";
    const { ocPrincipal } = await asking(org, KEY_ONLY);
    const token = await new SignJWT({ org_id: org, user_id: KEY_ONLY, oc_principal: ocPrincipal })
      .setProtectedHeader({ alg: "HS256" }).setIssuer("opencomputer-edge").setAudience("managedagents").setExpirationTime("1h")
      .sign(new TextEncoder().encode((env as unknown as { OC_MANAGED_AGENTS_SECRET: string }).OC_MANAGED_AGENTS_SECRET));
    expect((await SELF.fetch("https://managedagents.test/v1/connectors", { headers: { "x-opencomputer-agent-token": token } })).status).toBe(200);
    const stub = (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS.getByName(org);
    const known = await runInDurableObject(stub, (_instance, state) => [...state.storage.sql.exec("SELECT member, user_id FROM dashboard_members")]);
    expect(known).toEqual([{ member: await memberId(KEY_ONLY), user_id: KEY_ONLY }]);
  });
});
