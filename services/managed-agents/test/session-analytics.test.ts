import { describe, expect, it } from "vitest";
import type { Origin } from "../src/api-objects/objects.js";
import type { Principal } from "../src/auth/principal.js";
import type { Sql } from "../src/durable/sql.js";
import { promptSource, sessionCreatedFact, sessionSurface, shareFact } from "../src/actors/org/session-analytics.js";

function principal(over: Partial<Principal> = {}): Principal {
  return {
    org: "org_1",
    subject: "usr_a",
    kind: "member",
    via: "dashboard",
    scopes: [],
    audiences: [],
    admin: false,
    credential: { id: "c", expiresAt: null },
    ...over,
  };
}

function sql(opts: {
  origin: Origin;
  owner?: string;
  role?: string | null;
  metadata?: Record<string, string> | null;
  mine?: number;
  total?: number;
  slack?: number;
  knowledge?: string | null;
}): Sql {
  const session = {
    id: "cs_0000000000000001",
    owner: opts.owner ?? "usr_a",
    origin: JSON.stringify(opts.origin),
    metadata: opts.metadata ? JSON.stringify(opts.metadata) : null,
    role: opts.role ?? null,
  };
  return {
    exec<T>(query: string): T[] {
      if (query.startsWith("SELECT * FROM session WHERE id")) return [session] as T[];
      if (query.includes("WHERE owner")) return [{ c: opts.mine ?? 1 }] as T[];
      if (query.includes("slack_thread_key")) return [{ c: opts.slack ?? 0 }] as T[];
      if (query.includes("FROM session")) return [{ c: opts.total ?? 1 }] as T[];
      if (query.includes("FROM meta")) return [{ knowledge: opts.knowledge ?? null }] as T[];
      return [];
    },
    transaction: (fn) => fn(),
    arm() {},
  };
}

describe("session surface and prompt source", () => {
  it("maps the caller and origin onto the funnel surfaces", () => {
    expect(sessionSurface("member", "dashboard", "dashboard")).toBe("web");
    expect(sessionSurface("member", "app", "api")).toBe("web");
    expect(sessionSurface("member", "opc", "opc")).toBe("cli");
    expect(sessionSurface("key", "api", "api")).toBe("api");
    expect(sessionSurface("member", "slack", "slack")).toBe("slack");
    expect(sessionSurface("agent", "agent", "slack")).toBe("automation");
  });

  it("keeps a template token and drops anything that could carry text", () => {
    expect(promptSource({ surface: "web", role: "start", metadata: null, hasInput: true })).toBe("composer");
    expect(promptSource({ surface: "web", role: null, metadata: { template: "hello-world" }, hasInput: true })).toBe("hello-world");
    expect(promptSource({ surface: "web", role: null, metadata: { template: "https://secret.example/a" }, hasInput: true })).toBe("prompt");
    expect(promptSource({ surface: "slack", role: null, metadata: { prompt_source: "slash" }, hasInput: true })).toBe("slash");
    expect(promptSource({ surface: "automation", role: null, metadata: null, hasInput: false })).toBe("agent");
  });
});

describe("session.created facts", () => {
  it("counts the new row and names a dashboard user's first session", () => {
    const fact = sessionCreatedFact(
      sql({ origin: { type: "dashboard", client: null, slack: null }, mine: 1, total: 1, knowledge: "{\"owner\":\"acme\"}" }),
      principal(),
      "cs_0000000000000001",
      { analyticsUserId: "user_1", hasInput: true },
    );
    expect(fact).toMatchObject({
      distinctId: "user_1",
      person: true,
      firstSlack: false,
      properties: {
        surface: "web",
        is_first_session_for_user: true,
        is_first_session_for_org: true,
        session_index_for_user: 1,
        has_repo: true,
        prompt_source: "prompt",
        session_id: "cs_0000000000000001",
      },
    });
    expect(JSON.stringify(fact)).not.toContain("acme");
  });

  it("marks the org's first Slack thread and keeps later ones ordinary", () => {
    const origin: Origin = {
      type: "slack",
      client: null,
      slack: { teamId: "T1", channelId: "C1", channelName: "secret-channel", threadTs: "1.2", url: null },
    };
    const first = sessionCreatedFact(sql({ origin, mine: 3, total: 4, slack: 1 }), principal({ via: "slack", subject: "slack:T1:U1" }), "cs_0000000000000001", { hasInput: true });
    expect(first).toMatchObject({
      distinctId: "slack:T1:U1",
      firstSlack: true,
      workspace: "T1",
      properties: { surface: "slack", is_first_session_for_user: false, session_index_for_user: 3, prompt_source: "slack", has_repo: false },
    });
    expect(JSON.stringify(first)).not.toContain("secret-channel");
    const again = sessionCreatedFact(sql({ origin, slack: 2 }), principal({ via: "slack" }), "cs_0000000000000001", { hasInput: true });
    expect(again?.firstSlack).toBe(false);
  });

  it("attributes an agent's thread to the org, not a person", () => {
    const fact = sessionCreatedFact(
      sql({ origin: { type: "slack", client: null, slack: null }, mine: 2, total: 2 }),
      principal({ kind: "agent", via: "agent", subject: "cs_parent" }),
      "cs_0000000000000001",
      { hasInput: true },
    );
    expect(fact).toMatchObject({ distinctId: "org:org_1", person: false, firstSlack: false, properties: { surface: "automation", prompt_source: "agent" } });
  });
});

describe("session.shared facts", () => {
  it("counts people and names the surface, without their ids", () => {
    const fact = shareFact(principal({ via: "slack", subject: "slack:T1:U1" }), "cs_1", "people", 2);
    expect(fact).toEqual({
      distinctId: "slack:T1:U1",
      person: true,
      properties: { session_id: "cs_1", mode: "people", people_count: 2, surface: "slack" },
    });
  });
});
