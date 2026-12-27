// The HTTP API of tracks and threads (spec 37), slice 3: /live and its revoke, PATCH and aside
// through Org, the agents' routes and result diffs. The actors are fakes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import { routeComputerDashboard } from "../src/http/dashboard/routes.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { agentIdentity, keyIdentity, memberIdentity } from "./fixtures/identity.js";
import { PRINCIPAL_HEADER, upgradePrincipal } from "../src/actors/live/contract.js";
import { forgetMergeMethods } from "../src/edge/github-pull.js";

const ORG = "org_1";
const USER = "user_01JABCDEFGHJKMNPQRSTVWXYZ0";
const SID = "cs_0123456789abcdef";
const RID = "res_0123456789abcdef";

const member = memberIdentity(ORG, USER);
const agent = agentIdentity(ORG, SID, ["sessions:read", "sessions:write"]);

function setup(env: Record<string, unknown>, waitUntil?: (promise: Promise<unknown>) => void) {
  const stub: ComputerApiStub = { computerApi: vi.fn() };
  return async (method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; identity?: RequestIdentity } = {}) => {
    const url = new URL(`https://blue.test/v1/computer${path}`);
    const res = await routeComputerApi(
      new Request(url, {
        method,
        headers: { "content-type": "application/json", ...opts.headers },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      }),
      env as never,
      opts.identity ?? member,
      ORG,
      stub,
      url.pathname.slice("/v1/computer".length),
      waitUntil,
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };
}
const ns = (actor: unknown) => ({ getByName: vi.fn(() => actor) });

afterEach(() => vi.unstubAllGlobals());

describe("/live (spec 38)", () => {
  it("passes the upgrade to the organization's Live with the principal it verified", async () => {
    const live = { fetch: vi.fn(async () => new Response(null, { status: 200 })) };
    const call = setup({ LIVE: ns(live) });
    const headers = { upgrade: "websocket", "x-opencomputer-agent-token": "t", [PRINCIPAL_HEADER]: JSON.stringify({ org: "forged" }) };
    expect((await call("GET", "/live", { headers })).status).toBe(200);
    const sent = (live.fetch.mock.calls[0] as unknown as [Request])[0];
    expect(upgradePrincipal(sent)).toMatchObject({ org: ORG, kind: "member" });
    expect(sent.headers.get("upgrade")).toBe("websocket");
    expect(sent.headers.get("x-opencomputer-agent-token")).toBeNull();
    expect((await call("GET", "/live")).status).toBe(426);
  });

  it("the edge's revoke reaches Live; only from the edge", async () => {
    const live = { revoke: vi.fn(async () => undefined) };
    const edge = { kind: "user", userId: "opencomputer-edge", accountId: ORG, organizationId: ORG } as RequestIdentity;
    const revoke = (env: unknown, identity: RequestIdentity, body: unknown) =>
      routeComputerDashboard(new Request("https://blue.test/v1/internal/live/revoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env as never, identity, () => {});
    expect((await revoke({ LIVE: ns(live) }, edge, { org: ORG, credentialId: "key_1" }))?.status).toBe(204);
    expect(live.revoke).toHaveBeenCalledWith("key_1");
    expect((await revoke({ LIVE: ns(live) }, edge, { org: "org_2", credentialId: "key_1" }))?.status).toBe(403);
    expect((await revoke({ LIVE: ns(live) }, member, { org: ORG, credentialId: "key_1" }))?.status).toBe(403);
    expect(live.revoke).toHaveBeenCalledTimes(1);
  });
});

describe("PATCH and aside (spec 37.2)", () => {
  const session = { id: SID, title: "x" };
  it("every field is one Org.patchSession, so all apply or none; settings wait on the entry Org owes", async () => {
    const accepted: { id: string; kind: string; body: unknown }[] = [];
    const log = { accept: vi.fn(async (_p: unknown, entry: { id: string; kind: string; body: unknown }) => (accepted.push(entry), { ok: true, id: entry.id, duplicate: true, outcome: { state: "waiting" } })) };
    const org = { patchSession: vi.fn(async () => ({ ok: true, session })), mutate: vi.fn(), getSession: vi.fn() };
    const call = setup({ ORGS: ns(org), SESSION_LOG: ns(log) });
    const body = { title: "t", archived: true, metadata: { a: "b" }, model: "claude-opus-5-5", access: { mode: "org" } };
    const r = await call("PATCH", `/sessions/${SID}`, { body, headers: { "idempotency-key": "k" } });
    expect(org.patchSession).toHaveBeenCalledTimes(1);
    const [, sid, patch] = org.patchSession.mock.calls[0] as unknown as [unknown, string, Record<string, unknown> & { settings: { id: string } }];
    expect(sid).toBe(SID);
    expect(patch).toEqual({ title: "t", archived: true, metadata: { a: "b" }, access: { mode: "org" }, settings: { id: expect.stringMatching(/^ie_/), body: { model: "claude-opus-5-5" } } });
    expect(org.mutate).not.toHaveBeenCalled();
    expect(org.getSession).not.toHaveBeenCalled();
    // The same entry, accepted again to wait for it; still waiting: 202 with its id.
    expect(accepted).toEqual([{ id: patch.settings.id, kind: "settings", body: { model: "claude-opus-5-5" } }]);
    expect(r).toMatchObject({ status: 202, body: { accepted: true, id: patch.settings.id, session } });
    // A retry with the key is the same entry.
    await call("PATCH", `/sessions/${SID}`, { body, headers: { "idempotency-key": "k" } });
    expect((org.patchSession.mock.calls[1] as unknown as [unknown, string, { settings: { id: string } }])[2].settings.id).toBe(patch.settings.id);
    // Without settings nothing waits.
    expect(await call("PATCH", `/sessions/${SID}`, { body: { archived: false } })).toMatchObject({ status: 200, body: { session } });
    expect(org.patchSession).toHaveBeenLastCalledWith(expect.anything(), SID, { archived: false });
    expect(log.accept).toHaveBeenCalledTimes(2);
  });

  it("a refused patch is the reply, and nothing is sent to the log", async () => {
    const log = { accept: vi.fn() };
    const org = { patchSession: vi.fn(async () => ({ ok: false, code: "forbidden", status: 403, message: "no" })) };
    const r = await setup({ ORGS: ns(org), SESSION_LOG: ns(log) })("PATCH", `/sessions/${SID}`, { body: { title: "t", model: "claude-opus-5-5" } });
    expect(r.status).toBe(403);
    expect(log.accept).not.toHaveBeenCalled();
  });

  it("one who is not the owner gets Org's owner_only, never an access view (owner first)", async () => {
    const org = { patchSession: vi.fn(async () => ({ ok: false, code: "forbidden", status: 403, reason: "owner_only" })) };
    const r = await setup({ ORGS: ns(org) })("PATCH", `/sessions/${SID}`, { body: { access: { mode: "org" } } });
    expect(r).toMatchObject({ status: 403, body: { error: { code: "forbidden", reason: "owner_only" } } });
  });

  it("aside sets and clears Org's column", async () => {
    const org = { patchSession: vi.fn(async () => ({ ok: true, session })) };
    const call = setup({ ORGS: ns(org) });
    expect(await call("PUT", `/sessions/${SID}/aside`, { body: { ref: "trk_1" } })).toMatchObject({ status: 200, body: { session } });
    expect(org.patchSession).toHaveBeenLastCalledWith(expect.anything(), SID, { aside: "trk_1" });
    expect((await call("DELETE", `/sessions/${SID}/aside`)).status).toBe(200);
    expect(org.patchSession).toHaveBeenLastCalledWith(expect.anything(), SID, { aside: null });
    expect((await call("PUT", `/sessions/${SID}/aside`, { body: { ref: "a b" } })).status).toBe(400);
    const reader = keyIdentity(ORG, USER, ["sessions:read"]);
    expect((await call("PUT", `/sessions/${SID}/aside`, { body: { ref: "x" }, identity: reader })).status).toBe(403);
    expect(org.patchSession).toHaveBeenCalledTimes(2);
  });
});

describe("the agents' routes (spec 37.2)", () => {
  it("tell-track and Slack post are an agent's only", async () => {
    const call = setup({ ORGS: ns({}), SLACK: ns({}) });
    expect((await call("POST", "/work/tell-track", { body: { message: "hi" } })).body.error.reason).toBe("agents_only");
    expect((await call("POST", "/slack/threads/T1:C1:1.2/messages", { body: { text: "hi" } })).body.error.reason).toBe("agents_only");
  });

  it("tell-track without a track agent is 404", async () => {
    const org = { trackAgent: vi.fn(async () => null) };
    const r = await setup({ ORGS: ns(org) })("POST", "/work/tell-track", { body: { message: "hi" }, identity: agent });
    expect(r.status).toBe(404);
    expect((await setup({ ORGS: ns(org) })("POST", "/work/tell-track", { body: { message: "hi", x: 1 }, identity: agent })).status).toBe(400);
  });

  it("Slack post goes through the Slack actor", async () => {
    const slack = { post: vi.fn(async () => ({ ok: true, ts: "1.3" })) };
    const call = setup({ SLACK: ns(slack) });
    expect(await call("POST", `/slack/threads/${encodeURIComponent("T1:C1:1.2")}/messages`, { body: { text: "hi" }, identity: agent })).toMatchObject({ status: 200, body: { ts: "1.3" } });
    expect(slack.post).toHaveBeenCalledWith(expect.objectContaining({ kind: "agent", session: SID }), "T1:C1:1.2", "hi");
    expect((await call("POST", "/slack/threads/a%20b/messages", { body: { text: "hi" }, identity: agent })).status).toBe(404);
  });
});

describe("result diffs (spec 37.1)", () => {
  it("fetches the pull request's diff with the repository's token; ETag is the head", async () => {
    const org = { result: vi.fn(async () => ({ id: RID, ref: "https://github.com/o/r/pull/7" })) };
    const accounts = { gitHubRepoToken: vi.fn(async () => ({ outcome: "minted", token: "t", expiresAt: "2099-01-01T00:00:00Z" })) };
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
      (init.headers as Record<string, string>).accept === "application/vnd.github.diff" ? new Response("diff --git") : Response.json({ head: { sha: "abc" } }));
    vi.stubGlobal("fetch", fetchMock);
    const call = setup({ ORGS: ns(org), ACCOUNTS: ns(accounts) });
    const r = await call("GET", `/work/results/${RID}/diff`);
    expect(r).toMatchObject({ status: 200, body: { protocol: 1, head: "abc", diff: "diff --git" } });
    expect(r.headers.get("etag")).toBe('"abc"');
    expect(accounts.gitHubRepoToken).toHaveBeenCalledWith({ owner: "o", repo: "r", permissions: { contents: "read", pull_requests: "read" } });
    expect((await call("GET", `/work/results/${RID}/diff`, { headers: { "if-none-match": '"abc"' } })).status).toBe(304);
  });

  it("a result that is no pull request is 404; another owner's is 409", async () => {
    const org = { result: vi.fn(async () => ({ id: RID, ref: "https://example.test/x" })) };
    expect((await setup({ ORGS: ns(org) })("GET", `/work/results/${RID}/diff`)).status).toBe(404);
    org.result.mockResolvedValue({ id: RID, ref: "https://github.com/other/r/pull/7" });
    const accounts = { gitHubRepoToken: vi.fn(async () => ({ outcome: "no_installation", message: "other/r is not in a GitHub account connected to this organization" })) };
    expect((await setup({ ORGS: ns(org), ACCOUNTS: ns(accounts) })("GET", `/work/results/${RID}/diff`)).body.error).toMatchObject({ code: "github_not_connected", message: expect.stringContaining("other/r") });
  });
});

describe("merging a result's pull request (work 118)", () => {
  const HEAD = "a".repeat(40);
  const row = (over: Record<string, unknown> = {}) => ({ id: RID, ref: "https://github.com/o/r/pull/7", type: "pr", state: "open", meta: null, pull: { head: HEAD, base: "main" }, ...over });
  const accounts = () => ({ gitHubRepoToken: vi.fn(async () => ({ outcome: "minted", token: "t", expiresAt: "2099-01-01T00:00:00Z" })) });
  const orgOf = (result: unknown) => ({
    mergeStart: vi.fn(async () => ({ ok: true, result, replay: null as unknown })),
    mergeIntent: vi.fn(async () => ({ ok: true })),
    mutate: vi.fn(async () => ({ protocol: 1, ops: [], results: {} })),
  });
  const open = { node_id: "PR_1", number: 7, title: "Login PR", html_url: "https://github.com/o/r/pull/7", state: "open", merged: false, draft: false, mergeable: true, head: { sha: HEAD, ref: "feat/x", repo: { full_name: "o/r" } }, base: { ref: "main", repo: { full_name: "o/r" } } };
  /** GitHub by `METHOD path`; a call it has no answer for fails the test. */
  const github = (answers: Record<string, (body: Record<string, unknown>) => Response>) => {
    const mock = vi.fn(async (url: string, init: RequestInit) => {
      const key = `${init.method ?? "GET"} ${url.replace("https://api.github.com", "").replace("/repos/o/r", "")}`;
      const answer = answers[key];
      if (!answer) throw new Error(`unexpected ${key}`);
      return answer(init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {});
    });
    vi.stubGlobal("fetch", mock);
    return mock;
  };
  const sent = (mock: ReturnType<typeof github>) => mock.mock.calls.map(([url, init]) => `${init.method ?? "GET"} ${url.replace("https://api.github.com", "").replace("/repos/o/r", "")}`);
  const intents = (org: ReturnType<typeof orgOf>) => org.mergeIntent.mock.calls.map((c) => (c as unknown[])[2]);
  /** A route whose work past the reply is awaited with `settle()`. */
  const route = (env: Record<string, unknown>) => {
    const pending: Promise<unknown>[] = [];
    const call = setup(env, (p) => pending.push(p));
    return Object.assign(call, { settle: () => Promise.all(pending) });
  };
  const REPO = "GET ";
  const BASED = "GET /pulls?state=open&base=feat%2Fx&per_page=1";
  const DELETE = "DELETE /git/refs/heads/feat/x";
  const MERGE = "PUT /pulls/7/merge";
  const notMergeable = () => Response.json({ message: "Pull Request is not mergeable" }, { status: 405 });
  beforeEach(() => forgetMergeMethods());

  it("merges the head they saw straight away, Org beginning it in the call that starts it; replies before the branch is tidied", async () => {
    const org = orgOf(row());
    const acc = accounts();
    const mock = github({
      [MERGE]: (body) => (body.merge_method === "squash" ? Response.json({ message: "Squash merges are not allowed on this repository." }, { status: 405 }) : Response.json({ sha: "b".repeat(40), merged: true })),
      "GET /pulls/7": () => Response.json({ ...open, state: "closed", merged: true }),
      [REPO]: () => Response.json({ delete_branch_on_merge: false }),
      [BASED]: () => Response.json([]),
      [DELETE]: () => new Response(null, { status: 204 }),
    });
    const call = route({ ORGS: ns(org), ACCOUNTS: ns(acc) });
    const r = await call("POST", `/work/results/${RID}/merge`, { body: { head: HEAD, at: Date.now() }, headers: { "idempotency-key": "k1" } });
    expect(r).toMatchObject({ status: 200, body: { protocol: 1 } });
    expect(acc.gitHubRepoToken).toHaveBeenCalledWith({ owner: "o", repo: "r", permissions: { contents: "write", pull_requests: "write" } });
    // The pull request is not read first; what follows the merge comes after Org's record, the reply.
    expect(sent(mock).slice(0, 2)).toEqual([MERGE, MERGE]);
    expect(org.mutate.mock.invocationCallOrder[0]!).toBeLessThan(mock.mock.invocationCallOrder[2]!);
    expect(JSON.parse(mock.mock.calls[1]![1].body as string)).toMatchObject({ merge_method: "merge", sha: HEAD, commit_message: expect.stringMatching(/^Merged .*via OpenComputer\./) });
    const args = { resultId: RID, head: HEAD, at: expect.any(Number) };
    // Org hears of the merge before GitHub is asked for it, in the one call.
    expect(org.mergeStart).toHaveBeenCalledWith(expect.objectContaining({ kind: "member" }), RID, { name: "result.merge", args, idem: "k1" }, { head: HEAD });
    expect(org.mergeStart.mock.invocationCallOrder[0]!).toBeLessThan(mock.mock.invocationCallOrder[0]!);
    expect(org.mergeIntent).not.toHaveBeenCalled();
    expect(org.mutate).toHaveBeenCalledTimes(1);
    expect(org.mutate).toHaveBeenCalledWith(expect.objectContaining({ kind: "member" }), { name: "result.merge", args, merge: { number: 7, base: "main", head: HEAD, method: "merge", sha: "b".repeat(40), branchDeleted: false }, idem: "k1" });

    // After the reply: the branch is deleted, and Org told so.
    await call.settle();
    expect(sent(mock).slice(2)).toEqual(["GET /pulls/7", REPO, BASED, DELETE]);
    expect(org.mutate).toHaveBeenLastCalledWith(expect.anything(), { name: "result.merge", args, merge: { number: 7, base: "main", head: HEAD, method: "merge", sha: "b".repeat(40), branchDeleted: true } });

    // The next merge in that repository asks for the method it took first.
    mock.mockClear();
    await call("POST", `/work/results/${RID}/merge`, { body: { head: HEAD } });
    expect(sent(mock)[0]).toBe(MERGE);
    expect(JSON.parse(mock.mock.calls[0]![1].body as string)).toMatchObject({ merge_method: "merge" });
  });

  it("without the head they saw, reads the pull request first and begins the merge of its head", async () => {
    const org = orgOf(row({ pull: null }));
    const mock = github({ "GET /pulls/7": () => Response.json(open), [MERGE]: () => Response.json({ sha: "b".repeat(40) }), [REPO]: () => Response.json({ delete_branch_on_merge: true }) });
    const call = route({ ORGS: ns(org), ACCOUNTS: ns(accounts()) });
    expect((await call("POST", `/work/results/${RID}/merge`, { body: {} })).status).toBe(200);
    expect(org.mergeStart).toHaveBeenCalledWith(expect.anything(), RID, expect.anything(), undefined);
    expect(intents(org)).toEqual([{ head: HEAD }]);
    expect(org.mergeIntent.mock.invocationCallOrder[0]!).toBeLessThan(mock.mock.invocationCallOrder[1]!);
    expect(org.mutate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ merge: { number: 7, base: "main", head: HEAD, method: "squash", sha: "b".repeat(40), branchDeleted: false } }));
    await call.settle();
    // Read once: the tidying uses what was read.
    expect(sent(mock)).toEqual(["GET /pulls/7", MERGE, REPO]);
    expect(org.mutate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ merge: expect.objectContaining({ branchDeleted: true }) }));
  });

  it("a base not known before is told with the tidying", async () => {
    const org = orgOf(row({ pull: { head: HEAD } }));
    github({ [MERGE]: () => Response.json({ sha: "b".repeat(40) }), "GET /pulls/7": () => Response.json({ ...open, merged: true, head: { ...open.head, repo: { full_name: "them/r" } } }) });
    const call = route({ ORGS: ns(org), ACCOUNTS: ns(accounts()) });
    await call("POST", `/work/results/${RID}/merge`, { body: { head: HEAD } });
    expect(org.mutate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ merge: expect.objectContaining({ base: null, branchDeleted: false }) }));
    await call.settle();
    // A fork's branch is not ours to delete; the base is still said.
    expect(org.mutate).toHaveBeenCalledTimes(2);
    expect(org.mutate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ merge: expect.objectContaining({ base: "main", branchDeleted: false }) }));
  });

  it("the branch stays when another pull request is based on it, is not deleted twice when the repository deletes it, and only a branch that is gone counts", async () => {
    const merge = async (after: Record<string, () => Response>) => {
      const org = orgOf(row());
      const mock = github({ "GET /pulls/7": () => Response.json(open), [MERGE]: () => Response.json({ sha: "b".repeat(40) }), ...after });
      const call = route({ ORGS: ns(org), ACCOUNTS: ns(accounts()) });
      await call("POST", `/work/results/${RID}/merge`, { body: { head: HEAD } });
      await call.settle();
      const told = org.mutate.mock.calls[1] as unknown as [unknown, { merge: { branchDeleted: boolean } }] | undefined;
      return { deleted: told?.[1].merge.branchDeleted ?? false, calls: sent(mock).slice(2) };
    };
    const off = () => Response.json({ delete_branch_on_merge: false });
    expect(await merge({ [REPO]: () => Response.json({ delete_branch_on_merge: true }) })).toEqual({ deleted: true, calls: [REPO] });
    expect(await merge({ [REPO]: off, [BASED]: () => Response.json([{ number: 9 }]) })).toEqual({ deleted: false, calls: [REPO, BASED] });
    expect(await merge({ [REPO]: off, [BASED]: () => Response.json([]), [DELETE]: () => Response.json({ message: "Reference does not exist" }, { status: 422 }) })).toMatchObject({ deleted: true });
    expect(await merge({ [REPO]: off, [BASED]: () => Response.json([]), [DELETE]: () => Response.json({ message: "Cannot delete a protected branch" }, { status: 422 }) })).toMatchObject({ deleted: false });
  });

  it("refuses with the reason, read after GitHub refused: changed, draft, closed, conflicts, GitHub's own; the begun merge is taken off", async () => {
    const refusal = async (pull: Record<string, unknown>, body: Record<string, unknown> = { head: HEAD }, merge: () => Response = notMergeable) => {
      const org = orgOf(row());
      const mock = github({ "GET /pulls/7": () => Response.json({ ...open, ...pull }), [MERGE]: merge });
      const r = await setup({ ORGS: ns(org), ACCOUNTS: ns(accounts()) })("POST", `/work/results/${RID}/merge`, { body });
      expect(org.mutate).not.toHaveBeenCalled();
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("refused");
      return { ...r.body.error, calls: sent(mock), intents: intents(org) };
    };
    const modified = () => Response.json({ message: "Head branch was modified. Review and try the merge again." }, { status: 409 });
    expect(await refusal({}, { head: "c".repeat(40) }, modified)).toMatchObject({ reason: "changed", head: HEAD, calls: [MERGE, "GET /pulls/7"], intents: [null] });
    expect(await refusal({ draft: true })).toMatchObject({ reason: "draft" });
    expect(await refusal({ state: "closed" })).toMatchObject({ reason: "closed" });
    expect(await refusal({ mergeable: false })).toMatchObject({ reason: "conflicts", message: "The pull request conflicts with main." });
    expect(await refusal({}, {}, () => Response.json({ message: "Required status check \"ci\" is expected." }, { status: 405 }))).toMatchObject({ reason: "blocked", message: "Required status check \"ci\" is expected.", calls: ["GET /pulls/7", MERGE], intents: [{ head: HEAD }, null] });
    expect(await refusal({}, { head: HEAD }, () => Response.json({ message: "Required status check \"ci\" is expected." }, { status: 405 }))).toMatchObject({ reason: "blocked", calls: [MERGE, "GET /pulls/7"], intents: [null] });
    expect(await refusal({}, { head: HEAD }, modified)).toMatchObject({ reason: "changed" });
    // Read first, nothing is begun nor merged.
    expect(await refusal({ draft: true }, {})).toMatchObject({ reason: "draft", calls: ["GET /pulls/7"], intents: [] });
  });

  it("a stale click begins nothing and asks GitHub nothing; no connected installation takes the begun merge off", async () => {
    const org = orgOf(row());
    const mock = github({});
    const r = await setup({ ORGS: ns(org), ACCOUNTS: ns(accounts()) })("POST", `/work/results/${RID}/merge`, { body: { head: HEAD, at: Date.now() - 6 * 60_000 } });
    expect(r.body.error).toMatchObject({ code: "refused", reason: "stale" });
    expect(org.mergeStart).toHaveBeenCalledWith(expect.anything(), RID, expect.anything(), undefined);
    expect(mock).not.toHaveBeenCalled();

    const none = { gitHubRepoToken: vi.fn(async () => ({ outcome: "no_installation", message: "o/r is not connected" })) };
    const r2 = await setup({ ORGS: ns(org), ACCOUNTS: ns(none) })("POST", `/work/results/${RID}/merge`, { body: { head: HEAD } });
    expect(r2.body.error).toMatchObject({ code: "github_not_connected" });
    expect(intents(org)).toEqual([null]);
  });

  it("GitHub not answering the merge is 503 and the begun merge stands; another person's begun merge refuses this one", async () => {
    const org = orgOf(row());
    github({ [MERGE]: () => new Response("", { status: 502 }) });
    const call = setup({ ORGS: ns(org), ACCOUNTS: ns(accounts()) });
    expect((await call("POST", `/work/results/${RID}/merge`, { body: { head: HEAD } })).status).toBe(503);
    expect(org.mergeIntent).not.toHaveBeenCalled();

    org.mergeStart.mockResolvedValue({ ok: false, code: "refused", reason: "merging", by: "user:usr_b" } as never);
    let mock = github({});
    expect((await call("POST", `/work/results/${RID}/merge`, { body: { head: HEAD } })).body.error).toMatchObject({ code: "refused", reason: "merging", by: "user:usr_b" });
    expect(mock).not.toHaveBeenCalled();

    // Read first: Org's refusal comes after the read.
    org.mergeStart.mockResolvedValue({ ok: true, result: row(), replay: null });
    org.mergeIntent.mockResolvedValue({ ok: false, code: "refused", reason: "merging", by: "user:usr_b" } as never);
    mock = github({ "GET /pulls/7": () => Response.json(open) });
    expect((await call("POST", `/work/results/${RID}/merge`, { body: {} })).body.error).toMatchObject({ code: "refused", reason: "merging", by: "user:usr_b" });
    expect(sent(mock)).toEqual(["GET /pulls/7"]);
  });

  it("a pull request merged before is recorded, not merged again; a request already answered, Org's refusal and a bad head stop before GitHub", async () => {
    const org = orgOf(row());
    const merged = { ...open, state: "closed", merged: true, merge_commit_sha: "d".repeat(40) };
    let mock = github({ "GET /pulls/7": () => Response.json(merged) });
    const call = setup({ ORGS: ns(org), ACCOUNTS: ns(accounts()) });
    expect((await call("POST", `/work/results/${RID}/merge`, { body: {} })).status).toBe(200);
    expect(sent(mock)).toEqual(["GET /pulls/7"]);
    const before = { merge: { number: 7, base: "main", head: HEAD, method: null, sha: "d".repeat(40), branchDeleted: false } };
    expect(org.mutate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(before));

    // Asked straight away, GitHub says it is not mergeable: the begun merge is taken off first, so it is not taken for theirs.
    org.mutate.mockClear();
    mock = github({ [MERGE]: notMergeable, "GET /pulls/7": () => Response.json(merged) });
    expect((await call("POST", `/work/results/${RID}/merge`, { body: { head: HEAD } })).status).toBe(200);
    expect(sent(mock)).toEqual([MERGE, "GET /pulls/7"]);
    expect(intents(org)).toEqual([null]);
    expect(org.mergeIntent.mock.invocationCallOrder[0]!).toBeLessThan(org.mutate.mock.invocationCallOrder[0]!);
    expect(org.mutate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(before));

    mock.mockClear();
    org.mutate.mockClear();
    expect((await call("POST", `/work/results/${RID}/merge`, { body: { head: "main" } })).status).toBe(400);
    expect((await call("POST", `/work/results/${RID}/merge`, { body: { at: "now" } })).status).toBe(400);
    org.mergeStart.mockResolvedValue({ ok: true, result: row(), replay: { protocol: 1, value: { op: "op_1" } } });
    expect(await call("POST", `/work/results/${RID}/merge`, { body: { at: 1 }, headers: { "idempotency-key": "k1" } })).toMatchObject({ status: 200, body: { value: { op: "op_1" } } });
    org.mergeStart.mockResolvedValue({ ok: false, status: 403, code: "forbidden", message: "Only the thread's writers merge.", reason: "writers_only" } as never);
    expect(await call("POST", `/work/results/${RID}/merge`, { body: {} })).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
    expect(mock).not.toHaveBeenCalled();
    expect(org.mutate).not.toHaveBeenCalled();
  });

  it("revert opens the merged pull request's revert and merges it; one GitHub will not merge stays open and is not opened twice", async () => {
    const org = orgOf(row({ state: "merged" }));
    const url = "https://github.com/o/r/pull/8";
    const revert = { ...open, number: 8, title: "Revert \"Login PR\"", html_url: url, head: { sha: "f".repeat(40), ref: "revert-7-feat/x", repo: { full_name: "o/r" } } };
    const FOUND = "GET /pulls?state=all&head=o%3Arevert-7-feat%2Fx&per_page=10";
    const TIDY = ["GET ", "GET /pulls?state=open&base=revert-7-feat%2Fx&per_page=1", "DELETE /git/refs/heads/revert-7-feat/x"];
    const answers = {
      "GET /pulls/7": () => Response.json({ ...open, state: "closed", merged: true }),
      [FOUND]: () => Response.json([]),
      "POST /graphql": (body: Record<string, unknown>) => (expect(body.variables).toEqual({ id: "PR_1" }), Response.json({ data: { revertPullRequest: { revertPullRequest: { number: 8, url, title: "Revert" } } } })),
      "GET /pulls/8": () => Response.json(revert),
      "PUT /pulls/8/merge": () => Response.json({ sha: "e".repeat(40) }),
      [TIDY[0]!]: () => Response.json({ delete_branch_on_merge: false }),
      [TIDY[1]!]: () => Response.json([]),
      [TIDY[2]!]: () => new Response(null, { status: 204 }),
    };
    let mock = github(answers);
    const pending: Promise<unknown>[] = [];
    const route = setup({ ORGS: ns(org), ACCOUNTS: ns(accounts()) }, (p) => pending.push(p));
    // With what the request left running past its reply.
    const call = async (...args: Parameters<typeof route>) => {
      const r = await route(...args);
      await Promise.all(pending.splice(0));
      return r;
    };
    expect((await call("POST", `/work/results/${RID}/revert`, { headers: { "idempotency-key": "k2" } })).status).toBe(200);
    expect(sent(mock)).toEqual(["GET /pulls/7", FOUND, "POST /graphql", "GET /pulls/8", "PUT /pulls/8/merge", ...TIDY]);
    expect(org.mergeIntent).toHaveBeenCalledWith(expect.anything(), RID, "revert");
    expect(org.mutate).toHaveBeenLastCalledWith(expect.anything(), { name: "result.revert", args: { resultId: RID }, revert: { number: 8, url, title: "Revert \"Login PR\"", merged: true, why: null }, idem: "k2" });

    // It conflicts: left open, and said so.
    mock = github({ ...answers, "GET /pulls/8": () => Response.json({ ...revert, mergeable: false }) });
    await call("POST", `/work/results/${RID}/revert`);
    expect(sent(mock)).toEqual(["GET /pulls/7", FOUND, "POST /graphql", "GET /pulls/8"]);
    expect(org.mutate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ revert: { number: 8, url, title: "Revert \"Login PR\"", merged: false, why: "The revert conflicts with main." } }));
    // A rule holds it: GitHub's words.
    mock = github({ ...answers, "PUT /pulls/8/merge": () => Response.json({ message: "At least 1 approving review is required." }, { status: 405 }) });
    await call("POST", `/work/results/${RID}/revert`);
    expect(org.mutate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ revert: expect.objectContaining({ merged: false, why: "At least 1 approving review is required." }) }));

    // Asked again with that revert on the result, or with one GitHub has that Org never heard of: the same one is tried, no second opened.
    org.mergeStart.mockResolvedValue({ ok: true, replay: null, result: row({ state: "merged", pull: { revert: { number: 8, url, merged: false } } }) });
    mock = github(answers);
    await call("POST", `/work/results/${RID}/revert`);
    expect(sent(mock).slice(0, 2)).toEqual(["GET /pulls/8", "PUT /pulls/8/merge"]);
    org.mergeStart.mockResolvedValue({ ok: true, replay: null, result: row({ state: "merged" }) });
    mock = github({ ...answers, [FOUND]: () => Response.json([{ number: 8, html_url: url, title: "Revert", state: "open" }]) });
    await call("POST", `/work/results/${RID}/revert`);
    expect(sent(mock).slice(0, 4)).toEqual(["GET /pulls/7", FOUND, "GET /pulls/8", "PUT /pulls/8/merge"]);

    // GitHub will not open one: the begun revert is taken off.
    org.mergeIntent.mockClear();
    github({ ...answers, "POST /graphql": () => Response.json({ errors: [{ message: "Pull request cannot be reverted." }] }) });
    expect((await call("POST", `/work/results/${RID}/revert`)).body.error).toMatchObject({ code: "refused", reason: "blocked", message: "Pull request cannot be reverted." });
    expect(org.mergeIntent.mock.calls.map((c) => (c as unknown[])[2])).toEqual(["revert", null]);

    org.mergeStart.mockResolvedValue({ ok: true, replay: null, result: row() });
    expect((await call("POST", `/work/results/${RID}/revert`)).body.error).toMatchObject({ code: "refused", reason: "not_merged" });
  });

  it("a pull request just added is read from GitHub once, after the reply", async () => {
    const org = { mutate: vi.fn(async () => ({ protocol: 1, value: { resultId: RID } })), result: vi.fn(async () => row({ pull: null })), acceptPull: vi.fn(async () => undefined) };
    github({ "GET /pulls/7": () => Response.json(open) });
    const pending: Promise<unknown>[] = [];
    const r = await setup({ ORGS: ns(org), ACCOUNTS: ns(accounts()) }, (p) => pending.push(p))("PUT", `/work/results/${RID}`, { body: { sid: "cs_0000000000000001", kind: "pr", ref: "https://github.com/o/r/pull/7", title: "Login PR" } });
    expect(r.status).toBe(200);
    await Promise.all(pending);
    expect(org.acceptPull).toHaveBeenCalledWith({ url: "https://github.com/o/r/pull/7", state: "open", checks: null, title: "Login PR", at: expect.any(Number), head: HEAD, draft: false, base: "main", sha: null });
  });

  it("an agent does not merge", async () => {
    const org = orgOf(row());
    const r = await setup({ ORGS: ns(org), ACCOUNTS: ns(accounts()) })("POST", `/work/results/${RID}/merge`, { body: {}, identity: agent });
    expect(r.status).toBe(403);
    expect(org.mergeStart).not.toHaveBeenCalled();
  });
});
