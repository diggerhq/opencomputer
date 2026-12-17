import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import { MUTATIONS, reportOf } from "../src/actors/org/mutations/run.js";
import { shareFact } from "../src/actors/org/session-analytics.js";

/** What an accepted mutation tells analytics (work 171, 3.1): declared beside the mutation, read by name. */

const A: Principal = {
  org: "org_t",
  admin: false,
  credential: { id: "c", expiresAt: null },
  subject: "usr_a",
  kind: "member",
  via: "app",
  scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"],
  audiences: ["org", "member:usr_a"],
};

describe("a mutation's report", () => {
  it("is `session.shared` for thread.writers: the organization, or the people among the writers", () => {
    expect(reportOf(A, "thread.writers", { sid: "cs_1", writers: "members" })).toEqual(shareFact(A, "cs_1", "org", 0));
    expect(reportOf(A, "thread.writers", { sid: "cs_1", writers: ["user:usr_a", "user:usr_b", "agent:cs_2"] })).toEqual(shareFact(A, "cs_1", "people", 2));
    expect(reportOf(A, "thread.writers", { sid: "cs_1", writers: [] })).toMatchObject({ properties: { session_id: "cs_1", mode: "people", people_count: 0 } });
  });

  it("is nothing without a session, for any other mutation, and for a name that is none", () => {
    expect(reportOf(A, "thread.writers", { writers: "members" })).toBeNull();
    expect(reportOf(A, "thread.writers", { sid: 7, writers: "members" })).toBeNull();
    expect(reportOf(A, "thread.writers", null)).toBeNull();
    for (const name of Object.keys(MUTATIONS).filter((n) => n !== "thread.writers")) expect(reportOf(A, name, { sid: "cs_1", writers: "members" }), name).toBeNull();
    expect(reportOf(A, "toString", { sid: "cs_1" })).toBeNull();
  });
});
