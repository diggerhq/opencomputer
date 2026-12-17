// The HTTP API of areas and work (design 025, sections 8.4 and 8.8): the mutation routes, the reads
// and `tell`, all Org's, as the principal. Org is a fake.

import { describe, expect, it, vi } from "vitest";

import { routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { agentIdentity, keyIdentity, memberIdentity } from "./fixtures/identity.js";

const ORG = "org_1";
const USER = "user_01JABCDEFGHJKMNPQRSTVWXYZ0";
const SID = "cs_0123456789abcdef";
const AID = "ar_0123456789abcdef";
const WID = "wk_0123456789abcdef";
const ASK = "ask_0123456789abcdef";
const TURN = "tn_0123456789ab";

const member = memberIdentity(ORG, USER);
const key = (scopes: string[]) => keyIdentity(ORG, USER, scopes);
const agent = agentIdentity(ORG, SID, ["sessions:read", "work:read", "work:write"]);

function setup(org: Record<string, unknown>) {
  const env = { ORGS: { getByName: vi.fn(() => org) } };
  const stub: ComputerApiStub = { computerApi: vi.fn() };
  return async (method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; identity?: RequestIdentity } = {}) => {
    const url = new URL(`https://blue.test/v1/computer${path}`);
    const res = await routeComputerApi(
      new Request(url, { method, headers: { "content-type": "application/json", ...opts.headers }, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) }),
      env as never,
      opts.identity ?? member,
      ORG,
      stub,
      url.pathname.slice("/v1/computer".length),
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}

describe("the mutation routes of areas and work (8.4)", () => {
  it("names every route's mutation with the path's ids", async () => {
    const org = { mutate: vi.fn(async () => ({ protocol: 1, version: 1, op: null })) };
    const call = setup(org);
    const cases: [string, string, string, Record<string, string>][] = [
      ["POST", "/work/areas", "area.create", {}],
      ["PUT", `/work/areas/${AID}/name`, "area.rename", { areaId: AID }],
      ["PUT", `/work/areas/${AID}/held-to`, "area.hold", { areaId: AID }],
      ["PUT", `/work/areas/${AID}/session`, "area.open", { areaId: AID }],
      ["PUT", `/work/areas/${AID}/instructions`, "area.instruct", { areaId: AID }],
      ["PUT", `/work/areas/${AID}/archive`, "area.archive", { areaId: AID }],
      ["DELETE", `/work/areas/${AID}/archive`, "area.restore", { areaId: AID }],
      ["PUT", `/work/areas/${AID}/notes`, "notes.save", { areaId: AID }],
      ["POST", "/work/items", "work.start", {}],
      ["PUT", `/work/items/${WID}/standing`, "work.report", { workId: WID }],
      ["POST", `/work/items/${WID}/finish`, "work.finish", { workId: WID }],
      ["POST", `/work/items/${WID}/end`, "work.end", { workId: WID }],
      ["POST", `/work/items/${WID}/reopen`, "work.reopen", { workId: WID }],
      ["PUT", `/work/items/${WID}/area`, "work.move", { workId: WID }],
      ["PUT", `/work/items/${WID}/title`, "work.rename", { workId: WID }],
      ["PUT", `/work/items/${WID}/keep`, "work.keep", { workId: WID }],
      ["POST", `/work/items/${WID}/decisions`, "work.decided", { workId: WID }],
      ["PUT", `/work/items/${WID}/position`, "work.reorder", { workId: WID }],
      ["PUT", `/work/asks/${ASK}`, "ask.open", { askId: ASK }],
      ["POST", `/work/asks/${ASK}/answer`, "ask.answer", { askId: ASK }],
      ["POST", `/work/asks/${ASK}/withdraw`, "ask.withdraw", { askId: ASK }],
      ["POST", "/work/sessions", "session.start", {}],
      ["POST", `/work/sessions/${SID}/stop`, "session.stop", { sid: SID }],
      // `stop` takes a piece of work where it takes a session (the runner's `stop` tool names either).
      ["POST", `/work/sessions/${WID}/stop`, "session.stop", { sid: WID }],
      ["PUT", `/work/sessions/${SID}/title`, "session.rename", { sid: SID }],
      ["PUT", `/work/sessions/${SID}/writers`, "session.writers", { sid: SID }],
      ["PUT", `/work/sessions/${SID}/access`, "session.access", { sid: SID }],
      ["DELETE", `/work/sessions/${SID}`, "session.delete", { sid: SID }],
      ["PUT", `/work/seen/${WID}`, "seen.set", { subject: WID }],
    ];
    for (const [method, path, name, args] of cases) {
      expect([path, (await call(method, path, { body: {}, headers: { "idempotency-key": "k1" } })).status]).toEqual([path, 200]);
      expect(org.mutate).toHaveBeenLastCalledWith(expect.anything(), { name, args, idem: "k1", person: { name: null, email: null } });
    }
  });

  it("a malformed id in the path is not found, and only a stop takes work for a session", async () => {
    const org = { mutate: vi.fn(async () => ({ protocol: 1, version: 1 })) };
    const call = setup(org);
    for (const [method, path] of [
      ["PUT", "/work/areas/nope/name"],
      ["PUT", "/work/items/cs_0123456789abcdef/standing"],
      ["PUT", "/work/asks/x/"],
      ["PUT", `/work/sessions/${WID}/title`],
    ] as const)
      expect([path, (await call(method, path, { body: {} })).status]).toEqual([path, 404]);
    expect(org.mutate).not.toHaveBeenCalled();
  });

  it("passes the turn the runner is in, when it has the shape of one", async () => {
    const org = { mutate: vi.fn(async () => ({ protocol: 1, version: 2 })) };
    const call = setup(org);
    const body = { stands: "Totals fixed", next: null, hearNextAt: null, wait: null };
    expect((await call("PUT", `/work/items/${WID}/standing`, { identity: agent, body, headers: { "x-oc-turn": TURN, "idempotency-key": "k2" } })).status).toBe(200);
    expect(org.mutate).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent", session: SID }), expect.objectContaining({ name: "work.report", args: { ...body, workId: WID }, turn: TURN }));
    await call("PUT", `/work/items/${WID}/standing`, { identity: agent, body, headers: { "x-oc-turn": "not a turn" } });
    expect((org.mutate.mock.lastCall as unknown as unknown[])[1]).not.toHaveProperty("turn");
  });
});

describe("tell (8.8)", () => {
  const to = { kind: "work", id: WID, name: "Fix totals", sessionId: "cs_fedcba9876543210" };

  it("an agent's message is accepted with where it went and how", async () => {
    const org = { tell: vi.fn(async () => ({ ok: true, id: "m1", to, delivery: "queued" })) };
    const call = setup(org);
    const r = await call("POST", "/work/tell", { identity: agent, body: { id: "m1", to: WID, text: "Start with March.", handOn: true, said: { session: SID, turn: TURN } }, headers: { "x-oc-turn": TURN } });
    expect(r).toEqual({ status: 202, body: { accepted: true, id: "m1", to, delivery: "queued" } });
    expect(org.tell).toHaveBeenCalledWith(expect.objectContaining({ kind: "agent", session: SID }), expect.objectContaining({ id: "m1", to: WID, text: "Start with March.", handOn: true, said: { session: SID, turn: TURN }, turn: TURN }));
  });

  it("only agents tell; a body out of shape is refused before Org; Org's refusals keep their reason", async () => {
    const org = { tell: vi.fn(async () => ({ ok: false, code: "refused", reason: "not_said", message: "This turn has no line of a person to hand on." })) };
    const call = setup(org);
    const mine = await call("POST", "/work/tell", { body: { id: "m1", to: WID, text: "x" } });
    expect(mine.status).toBe(403);
    expect(mine.body.error).toMatchObject({ code: "forbidden", reason: "agents_only" });
    for (const [body, field] of [
      [{ to: WID, text: "x" }, "id"],
      [{ id: "m1", to: "the billing area", text: "x" }, "to"],
      [{ id: "m1", to: WID, text: "  " }, "text"],
      [{ id: "m1", to: WID, text: "x".repeat(100_001) }, "text"],
      [{ id: "m1", to: WID, text: "x", blocking: "yes" }, "blocking"],
    ] as const) {
      const r = await call("POST", "/work/tell", { identity: agent, body });
      expect([field, r.status, r.body.error.field]).toEqual([field, 400, field]);
    }
    expect(org.tell).not.toHaveBeenCalled();
    const refused = await call("POST", "/work/tell", { identity: agent, body: { id: "m1", to: AID, text: "x", handOn: true } });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "refused", reason: "not_said" });
    org.tell.mockResolvedValueOnce({ ok: false, code: "not_found" } as never);
    expect((await call("POST", "/work/tell", { identity: agent, body: { id: "m2", to: SID, text: "x" } })).status).toBe(404);
  });
});

describe("the reads of areas and work (8.4)", () => {
  const rows = [{ kind: "area", id: AID }];

  it("one thing: its rows, or not found", async () => {
    const org = { areaRead: vi.fn(async (_p: unknown, q: { read: string }) => (q.read === "notes" ? { areaId: AID, rev: 2, text: "n", spans: [] } : q.read === "notesRevisions" ? { rows: [{ rev: 2 }] } : { rows })) };
    const call = setup(org);
    expect(await call("GET", "/work/areas")).toEqual({ status: 200, body: { protocol: 1, rows } });
    expect(org.areaRead).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "member" }), { read: "areas" });
    expect((await call("GET", `/work/sessions/${SID}`)).body).toEqual({ protocol: 1, rows });
    expect(org.areaRead).toHaveBeenLastCalledWith(expect.anything(), { read: "session", sid: SID });
    expect((await call("GET", `/work/items/${WID}`)).body).toEqual({ protocol: 1, rows });
    expect(org.areaRead).toHaveBeenLastCalledWith(expect.anything(), { read: "item", workId: WID });
    expect((await call("GET", `/work/areas/${AID}/notes`, { identity: agent })).body).toEqual({ protocol: 1, areaId: AID, rev: 2, text: "n", spans: [] });
    expect(org.areaRead).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent" }), { read: "notes", areaId: AID });
    expect((await call("GET", `/work/areas/${AID}/notes/revisions`)).body).toEqual({ protocol: 1, rows: [{ rev: 2 }] });
    expect(org.areaRead).toHaveBeenLastCalledWith(expect.anything(), { read: "notesRevisions", areaId: AID });

    org.areaRead.mockResolvedValue(null as never);
    expect((await call("GET", `/work/sessions/${SID}`)).body.error.code).toBe("session_not_found");
    expect((await call("GET", `/work/items/${WID}`)).status).toBe(404);
    expect((await call("GET", `/work/areas/${AID}/notes`)).status).toBe(404);
    expect((await call("GET", "/work/items/nope")).status).toBe(404);
    expect((await call("GET", "/work/areas", { identity: key(["sessions:read"]) })).status).toBe(403);
  });

  it("pages: sessions, work a snapshot left out, an area's results", async () => {
    const org = { areaRead: vi.fn(async () => ({ rows, next: "p1.9" })) };
    const call = setup(org);
    expect(await call("GET", `/work/sessions?area=${AID}&limit=20`)).toEqual({ status: 200, body: { protocol: 1, rows, next: "p1.9" } });
    expect(org.areaRead).toHaveBeenLastCalledWith(expect.anything(), { read: "sessions", area: AID, limit: 20 });
    await call("GET", `/work/sessions?work=${WID}`);
    expect(org.areaRead).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ read: "sessions", work: WID }));
    await call("GET", "/work/items?state=lapsed");
    expect(org.areaRead).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ read: "items", state: "lapsed" }));
    await call("GET", `/work/results?area=${AID}`);
    expect(org.areaRead).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ read: "results", area: AID }));
    const calls = org.areaRead.mock.calls.length;
    for (const path of ["/work/sessions?limit=0", "/work/sessions?limit=201", "/work/sessions?area=nope", `/work/items?work=${WID}`, "/work/items?state=open", "/work/results?state=ended"]) expect([path, (await call("GET", path)).status]).toEqual([path, 400]);
    expect((await call("GET", "/work/sessions?before=f1.2")).status).toBe(409);
    expect(org.areaRead.mock.calls.length).toBe(calls);
    org.areaRead.mockResolvedValueOnce(null as never);
    expect((await call("GET", `/work/sessions?area=${AID}`)).status).toBe(404);
  });

  it("the ops a turn caused", async () => {
    const org = { areaRead: vi.fn(async () => ({ rows: [{ kind: "op", id: "op_1" }] })) };
    const call = setup(org);
    expect(await call("GET", `/work/ops?session=${SID}&turn=${TURN}`)).toEqual({ status: 200, body: { protocol: 1, rows: [{ kind: "op", id: "op_1" }] } });
    expect(org.areaRead).toHaveBeenCalledWith(expect.anything(), { read: "ops", session: SID, turn: TURN });
    expect((await call("GET", `/work/ops?session=${SID}`)).status).toBe(400);
    expect((await call("GET", `/work/ops?turn=${TURN}`)).status).toBe(400);
  });

  it("the overview, of the caller's place or a named area", async () => {
    const overview = { tracks: [], threads: [], now: "2026-01-01T00:00:00.000Z", asksOpen: 0, work: [], openWork: 0, helpers: [], areas: [] };
    const org = { overview: vi.fn(async () => overview) };
    const call = setup(org);
    expect(await call("GET", "/work/overview", { identity: agent, headers: { "x-oc-turn": TURN } })).toEqual({ status: 200, body: { protocol: 1, ...overview } });
    expect(org.overview).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "agent" }), {});
    await call("GET", `/work/overview?area=${AID}&state=ended&limit=5`, { identity: agent });
    expect(org.overview).toHaveBeenLastCalledWith(expect.anything(), { area: AID, state: "ended", limit: 5 });
    org.overview.mockResolvedValueOnce(null as never);
    expect((await call("GET", `/work/overview?area=${AID}`, { identity: agent })).status).toBe(404);
    for (const path of ["/work/overview?area=nope", "/work/overview?limit=0"]) expect([path, (await call("GET", path, { identity: agent })).status]).toEqual([path, 400]);
  });
});
