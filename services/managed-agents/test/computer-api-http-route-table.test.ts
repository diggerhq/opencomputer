import { describe, expect, it, vi } from "vitest";

import { MUTATION_TABLE } from "../src/actors/org/mutations/table.js";
import { offApiTable, routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import { ACTOR_OPS, matchApiRoute } from "../src/http/api/route-table.js";
import type { RequestIdentity } from "../src/edge/auth.js";

/**
 * The route table is the API's only gate: the edge forwards every `/computer/*` call as it came (work 211), so a route
 * is served when it is a row here, and nothing else under `/v1/computer` answers the API surface.
 */
const S = "/sessions/cs_01h";
const ROUTES: [op: string, method: string, path: string][] = [
  ["list", "GET", "/sessions"],
  ["create", "POST", "/sessions"],
  ["get", "GET", S],
  ["patch", "PATCH", S],
  ["aside.set", "PUT", `${S}/aside`],
  ["aside.clear", "DELETE", `${S}/aside`],
  ["sessions.interrupt", "POST", `${S}/interrupt`],
  ["sessions.compact", "POST", `${S}/compact`],
  ["sessions.suspend", "POST", `${S}/suspend`],
  ["sessions.resume", "POST", `${S}/resume`],
  ["turns.send", "POST", `${S}/turns`],
  ["turns.list", "GET", `${S}/turns`],
  ["turns.get", "GET", `${S}/turns/tn_1`],
  ["turns.cancel", "POST", `${S}/turns/tn_1/cancel`],
  ["events.list", "GET", `${S}/events`],
  ["usage.get", "GET", `${S}/usage`],
  ["asks.list", "GET", `${S}/asks`],
  ["asks.get", "GET", `${S}/asks/ak_1`],
  ["asks.answer", "POST", `${S}/asks/ak_1/answer`],
  ["asks.dismiss", "POST", `${S}/asks/ak_1/dismiss`],
  ["subagents.list", "GET", `${S}/subagents`],
  ["subagents.get", "GET", `${S}/subagents/toolu_1`],
  ["subagents.stop", "POST", `${S}/subagents/toolu_1/stop`],
  ["attachments.list", "GET", `${S}/attachments`],
  ["attachments.get", "GET", `${S}/attachments/at_1`],
  ["attachments.put", "PUT", `${S}/attachments/at_1`],
  ["attachments.delete", "DELETE", `${S}/attachments/at_1`],
  ["attachments.complete", "POST", `${S}/attachments/at_1/complete`],
  ["attachments.fail", "POST", `${S}/attachments/at_1/fail`],
  ["attachments.url", "GET", `${S}/attachments/at_1/url`],
  ["schedules.listAll", "GET", "/schedules"],
  ["schedules.list", "GET", `${S}/schedules`],
  ["schedules.create", "POST", `${S}/schedules`],
  ["schedules.get", "GET", `${S}/schedules/sch_1`],
  ["schedules.update", "PATCH", `${S}/schedules/sch_1`],
  ["schedules.end", "POST", `${S}/schedules/sch_1/end`],
  ["schedules.runs.list", "GET", `${S}/schedules/sch_1/runs`],
  ["schedules.runs.create", "POST", `${S}/schedules/sch_1/runs`],
  ["schedules.runs.get", "GET", `${S}/schedules/sch_1/runs/run_1`],
  ["bots.create", "POST", "/bots"],
  ["bots.list", "GET", "/bots"],
  ["bots.get", "GET", "/bots/cs_1"],
  ["bots.update", "PATCH", "/bots/cs_1"],
  ["bots.delete", "DELETE", "/bots/cs_1"],
  ["bots.messages.send", "POST", "/bots/cs_1/conversations/me/messages"],
  ["bots.conversations.list", "GET", "/bots/cs_1/conversations"],
  ["bots.conversations.get", "GET", "/bots/cs_1/conversations/user%3Ausr_1"],
  ["bots.conversations.put", "PUT", "/bots/cs_1/conversations/me"],
  ["bots.events", "GET", "/bots/cs_1/events"],
  ["bots.needs.list", "GET", "/bots/cs_1/needs"],
  ["bots.needs.answer", "POST", "/bots/cs_1/needs/nd_1/answer"],
  ["bots.doc.get", "GET", "/bots/cs_1/doc"],
  ["bots.doc.put", "PUT", "/bots/cs_1/doc"],
  ["bots.tell", "POST", "/bots/cs_1/tell"],
  ["feed", "GET", "/feed"],
  ["occurrences", "GET", "/occurrences"],
  ["live", "GET", "/live"],
  ["settings.get", "GET", "/settings"],
  ["settings.patch", "PATCH", "/settings"],
  ["ci.get", "GET", "/ci"],
  ["slack.post", "POST", "/slack/threads/C1:1.2/messages"],
  ["slack.post_channel", "POST", "/slack/channels/C1/messages"],
  ["work.threads", "GET", "/work/threads"],
  ["work.thread", "GET", "/work/threads/cs_01h"],
  ["work.page", "GET", "/work/threads/cs_01h/page"],
  ["work.start", "GET", "/work/threads/cs_01h/start"],
  ["work.links", "GET", "/work/threads/cs_01h/links"],
  ["work.doc", "GET", "/work/threads/cs_01h/doc"],
  ["work.doc.revisions", "GET", "/work/threads/cs_01h/doc/revisions/3"],
  ["work.overview", "GET", "/work/overview"],
  ["work.search", "GET", "/work/search"],
  ["work.repository.get", "GET", "/work/repository"],
  ["work.repository.put", "PUT", "/work/repository"],
  ["work.repositories", "GET", "/work/repositories"],
  ["work.review", "GET", "/work/results/res_1/review"],
  ["work.diff", "GET", "/work/results/res_1/diff"],
  ["work.file", "GET", "/work/results/res_1/file"],
  ["work.tell", "POST", "/work/tell-track"],
  ["work.device.start", "POST", "/work/devices"],
  ["work.device.stop", "DELETE", "/work/devices/dev_1"],
  ["work.device.stop_all", "DELETE", "/work/devices"],
  ["work.device.halt", "POST", "/work/results/res_1/stop"],
];
/** Mutations, listed from their own table. */
const FROM_TABLE = ["mutate", "work.merge", "work.revert"];

describe("the route table serves every op", () => {
  it("lists them all", () => {
    expect([...ROUTES.map(([op]) => op), ...FROM_TABLE].sort()).toEqual([...ACTOR_OPS].sort());
  });

  it.each(ROUTES)("%s: %s %s", (op, method, path) => {
    expect(matchApiRoute(method, path)?.op).toBe(op);
  });

  it.each(MUTATION_TABLE.map((m) => [m.name, m.method, m.path.replace(/\{\w+\}/g, "x_1")] as const))("%s: %s %s", (_name, method, path) => {
    expect(matchApiRoute(method, path)).not.toBeNull();
  });
});

describe("a segment is an id or a name, never another path", () => {
  it.each([
    ["GET", "/sessions/.hidden"],
    ["GET", "/sessions/a%2Fb"],
    ["GET", "/sessions/..%2Fme"],
    ["GET", "/sessions/%2E%2E"],
    ["GET", "/sessions/a%20b"],
    ["GET", "/sessions/%E0%A4%A"],
    ["GET", "/sessions//turns"],
    ["GET", "/sessions/cs_01h/"],
    ["GET", `/sessions/${"a".repeat(201)}`],
    ["GET", "sessions"],
  ])("refuses %s %s", (method, path) => {
    expect(matchApiRoute(method, path)).toBeNull();
  });

  it("takes the ids it is given", () => {
    expect(matchApiRoute("GET", "/sessions/cs_01h/subagents/toolu_1")?.op).toBe("subagents.get");
    expect(matchApiRoute("POST", "/slack/threads/C1:1.2/messages")?.op).toBe("slack.post");
    // The runner escapes a thread key's colons (computer/src/runner/threads.ts).
    expect(matchApiRoute("POST", `/slack/threads/${encodeURIComponent("T1:C1:1.2")}/messages`)?.op).toBe("slack.post");
  });

  it("hands on the ids it matched decoded, so no handler reads another value than the one checked", () => {
    expect(matchApiRoute("POST", "/slack/threads/T1%3AC1%3A1.2/messages")?.sub).toBe("T1:C1:1.2");
    expect(matchApiRoute("GET", "/sessions/%63s_01h")?.sessionId).toBe("cs_01h");
    expect(matchApiRoute("GET", "/work/threads/%63s_01h")?.args).toEqual({ sid: "cs_01h" });
    expect(matchApiRoute("PUT", "/work/threads/%63s_01h/title")?.args).toEqual({ sid: "cs_01h" });
    // A segment decoding to a `%` would decode again to something else.
    expect(matchApiRoute("GET", "/sessions/%2541")).toBeNull();
  });

  it("hands on a conversation's key whatever it is, so its route says what is wrong with it", () => {
    expect(matchApiRoute("PUT", "/bots/cs_1/conversations/a%20b")?.args).toEqual({ bot: "cs_1", key: "a b" });
    expect(matchApiRoute("PUT", "/bots/cs_1/conversations/a%2Fb")?.args).toEqual({ bot: "cs_1", key: "a/b" });
    expect(matchApiRoute("PUT", "/bots/cs_1/conversations/")).toBeNull();
    expect(matchApiRoute("PUT", "/bots/c%2F1/conversations/me")).toBeNull();
  });

  it("matches a literal only as written, as api-edge and the handlers behind the table read it", () => {
    expect(matchApiRoute("GET", "/%73essions")).toBeNull();
    expect(matchApiRoute("GET", "/liv%65")).toBeNull();
    expect(matchApiRoute("GET", "/service%2Dconnections")).toBeNull();
    expect(matchApiRoute("PUT", "/work/thread%73/cs_01h/title")).toBeNull();
  });
});

describe("the API surface reaches nothing off the table", () => {
  const api = (method: string, path: string, surface = true) =>
    new Request(`https://blue.test${path}`, { method, headers: surface ? { "x-opencomputer-surface": "api" } : {} });
  const off = (request: Request) => offApiTable(request, new URL(request.url));

  // Served under /v1/computer outside the table, for the dashboard, Slack, hosts and the edge itself.
  it.each([
    ["POST", "/v1/computer/slack/install"],
    ["DELETE", "/v1/computer/slack"],
    ["GET", "/v1/computer/slack/callback"],
    ["GET", "/v1/computer/host"],
    ["POST", "/v1/computer/agent/connect"],
    ["GET", "/v1/computer/connect"],
    ["GET", "/v1/computer/attachment-objects/at_1"],
    ["POST", "/v1/computer/keys/sync"],
    ["POST", "/v1/computer/members/left"],
    ["PUT", "/v1/computer/service-connections"],
    ["GET", "/v1/computer"],
  ])("refuses %s %s", async (method, path) => {
    const response = off(api(method, path));
    expect(response?.status).toBe(404);
    expect(((await response!.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("lets the table's rows, other surfaces and other paths through", () => {
    expect(off(api("GET", "/v1/computer/me"))).toBeNull();
    expect(off(api("GET", "/v1/computer/service-connections"))).toBeNull();
    expect(off(api("POST", "/v1/computer/slack/install", false))).toBeNull();
    expect(off(api("GET", "/v1/computerx"))).toBeNull();
    expect(off(api("POST", "/v1/internal/live/revoke"))).toBeNull();
  });
});

describe("the computer's service connections are a row", () => {
  const ORG = "org_1";
  const USER = "user_01JABCDEFGHJKMNPQRSTVWXYZ0";
  const identity = (kind: "member" | "agent") =>
    ({
      kind: "user", userId: USER, accountId: ORG, organizationId: ORG,
      ocPrincipal: {
        org: ORG, subject: kind === "member" ? "usr_1" : "cs_0123456789abcdef", kind, via: kind === "member" ? "dashboard" : "agent",
        ...(kind === "agent" ? { session: "cs_0123456789abcdef" } : {}),
        scopes: ["sessions:read"], audiences: [], admin: false, credential: { id: "c", expiresAt: null },
      },
    }) as RequestIdentity;
  const env = {
    ACCOUNTS: { getByName: vi.fn(() => ({ listComputerServiceAttachments: vi.fn(async () => []) })) },
  };
  const call = (who: "member" | "agent", method = "GET") => {
    const url = new URL("https://blue.test/v1/computer/service-connections");
    const stub: ComputerApiStub = { computerApi: vi.fn() };
    return routeComputerApi(new Request(url, { method }), env as never, identity(who), ORG, stub, "/service-connections");
  };

  it("lists them for a person, with the request's id", async () => {
    const response = await call("member");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ attachments: [] });
    expect(response.headers.get("x-request-id")).toMatch(/^req_/);
  });

  it("refuses the computer's own key", async () => {
    expect((await call("agent")).status).toBe(403);
  });

  it("grants and revokes only with sessions:write", async () => {
    for (const method of ["POST", "DELETE"]) {
      const response = await call("member", method);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { reason: "missing_scope", scope: "sessions:write" } });
    }
  });
});
