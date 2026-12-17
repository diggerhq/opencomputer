// The runner's Org client against Org's own HTTP handlers (design 025, section 8.4): every method of
// computer/src/runner/org.ts is called through the real route table and the real Org, so a path, a
// body or a reply the two sides name differently fails here. Org's calls out (logs, Computers, Live)
// are recorders; the log's answer for a turn is given by the test.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { CloudError, cloudApi } from "../../../computer/src/runner/cloud.js";
import { orgClient, type Org } from "../../../computer/src/runner/org.js";
import type { OrgDurableObject, OrgOut, TurnRead } from "../src/actors/org/durable-object.js";
import type { Principal } from "../src/auth/principal.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import { routeComputerApi, type ComputerApiStub } from "../src/http/api/dispatch.js";
import { agentIdentity } from "./fixtures/identity.js";

const ORGS = (env as unknown as { ORGS: DurableObjectNamespace }).ORGS;
const PREFIX = "/api/managed-agents/computer";
const TURN = "tn_0123456789ab";

type Sent = { method: string; path: string; status: number };
type Kit = {
  org: OrgDurableObject;
  sql: Sql;
  /** The runner's client as the agent of `session`, in turn `TURN`. */
  as: (session: string) => Org;
  /** Every request the clients made, in order. */
  sent: Sent[];
  /** The mutation calls to SessionLog.accept Org made, with the session they went to. */
  accepted: { session: string; input: string }[];
  person: Principal;
};

/** A real Org, its calls out recorded, and the runner's client wired to the real route handlers. */
async function withSeam<T>(name: string, fn: (kit: Kit) => Promise<T>): Promise<T> {
  return runInDurableObject(ORGS.getByName(name), async (instance, state) => {
    const org = instance as unknown as OrgDurableObject;
    const accepted: Kit["accepted"] = [];
    const nothing = async () => undefined;
    const out: OrgOut = {
      computer: () => ({ start: nothing, stop: nothing, setAccess: nothing, changed: nothing, accessCarry: async () => ({ accessDefault: null, apiAccessDefault: null }) }),
      log: (sessionId: string) => ({
        setAccess: nothing,
        destroy: nothing,
        accept: async (_p: unknown, entry: { id: string; body?: { input?: string } }) => (accepted.push({ session: sessionId, input: entry.body?.input ?? "" }), { ok: true, id: entry.id, duplicate: false, outcome: { state: "waiting" } }),
      }),
      slack: () => ({ announce: async () => ({ threadKey: "T1:C1:1.2" }), notify: nothing }),
      live: () => ({ publish: async () => ({ head: "" }) }),
      created: nothing,
      installationIndexed: nothing,
      boardRepository: async () => null,
      account: () => null,
      attachments: () => null,
      fetch: async () => new Response(null, { status: 404 }),
      // The turn every call is made in was written by the person.
      turnOf: async (): Promise<TurnRead> => ({ by: "user:usr_a", kind: "person", said: null, input: "Please do it", at: new Date().toISOString() }),
    } as unknown as OrgOut;
    org.out = out;

    const sent: Sent[] = [];
    const stub: ComputerApiStub = { computerApi: async () => { throw new Error("not Org's route"); } } as unknown as ComputerApiStub;
    const as = (session: string): Org => {
      const identity = agentIdentity(name, session, ["sessions:read", "work:read", "work:write"]);
      const api = cloudApi({
        key: async () => ({ token: "k", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), apiUrl: "https://blue.test" }),
        fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
          const url = new URL(String(input));
          expect(url.pathname.startsWith(PREFIX)).toBe(true);
          const suffix = url.pathname.slice(PREFIX.length);
          // The runner aborts by signal; the handlers are called in-process, so it is not passed on.
          const { signal: _signal, ...rest } = init ?? {};
          const res = await routeComputerApi(new Request(`https://blue.test/v1/computer${suffix}${url.search}`, rest), { ORGS: { getByName: () => org } } as never, identity, name, stub, suffix);
          sent.push({ method: init?.method ?? "GET", path: suffix, status: res.status });
          return res;
        }) as typeof fetch,
      });
      return orgClient(api, () => TURN);
    };
    const person: Principal = {
      org: name, subject: "usr_a", kind: "member", via: "app", admin: false, credential: { id: "c", expiresAt: null },
      scopes: ["sessions:read", "sessions:write", "work:read", "work:write"] as Principal["scopes"], audiences: ["org", "member:usr_a"],
    };
    try {
      return await fn({ org, sql: sqlOf(state.storage), as, sent, accepted, person });
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

/** A mutation by the person, straight to Org; its value. */
async function did<T = Record<string, unknown>>(kit: Kit, name: string, args: Record<string, unknown>): Promise<T> {
  const r = await kit.org.mutate(kit.person, { name, args });
  if ("error" in r) throw new Error(`refused ${name}: ${JSON.stringify(r.error)}`);
  return ((r as { value?: unknown }).value ?? {}) as T;
}

const one = <T = Record<string, unknown>>(sql: Sql, q: string, ...args: unknown[]): T => sql.exec<Record<string, unknown>>(q, ...args)[0] as T;
const WK = "wk_0000000000000001";
const future = (ms: number) => new Date(Date.now() + ms).toISOString();

describe("the runner's Org client against Org's routes (design 025, 8.4)", () => {
  it("every method reaches a route, with a body the mutation accepts and a reply the client reads", async () => {
    await withSeam("runner-seam", async (kit) => {
      const { sql } = kit;
      const { areaId } = await did<{ areaId: string }>(kit, "area.create", { name: "Billing" });
      const { sessionId: areaSession } = await did<{ sessionId: string }>(kit, "area.open", { areaId });
      const { areaId: other } = await did<{ areaId: string }>(kit, "area.create", { name: "Elsewhere" });
      const area = kit.as(areaSession);

      // startWork (work.start): the ids and the title come back.
      const started = await area.startWork({ areaId, workId: WK, brief: "Move the invoices to the new ledger", title: "Invoices", why: "asked", said: { session: areaSession, turn: TURN } }, "call_start");
      expect(started).toMatchObject({ workId: WK, title: "Invoices" });
      expect(started.sessionId).toMatch(/^cs_/);
      const workSession = started.sessionId!;
      expect(one(sql, "SELECT area_id, session_id FROM work WHERE id = ?", WK)).toEqual({ area_id: areaId, session_id: workSession });
      // The op's cause is the turn the header named, which the log says a person wrote.
      expect(one<{ name: string; by: string }>(sql, "SELECT name, by FROM op WHERE work_id = ? ORDER BY rowid LIMIT 1", WK)).toMatchObject({ name: "work.start", by: `agent:${areaSession}` });
      expect(one(sql, "SELECT cause_session, cause_turn FROM op WHERE work_id = ? AND name = 'work.start'", WK)).toEqual({ cause_session: areaSession, cause_turn: TURN });
      // A retried tool call (the same Idempotency-Key) starts nothing more and answers the same.
      expect(await area.startWork({ areaId, workId: WK, brief: "Move the invoices to the new ledger", title: "Invoices", why: "asked", said: { session: areaSession, turn: TURN } }, "call_start")).toEqual(started);
      expect(one<{ n: number }>(sql, "SELECT COUNT(*) AS n FROM work").n).toBe(1);

      const own = kit.as(workSession);

      // overview: the area's session sees its work; the work's session sees that work.
      const seen = await area.overview();
      expect(seen.area).toMatchObject({ id: areaId, name: "Billing" });
      expect(seen.work?.map((w) => w.id)).toEqual([WK]);
      expect(typeof seen.now).toBe("string");
      // Org holds no time zone for a person yet (8.11 wants one in this read): the runner echoes times in UTC until it does.
      expect(seen.zone).toBeUndefined();
      expect((await area.overview({ area: areaId, state: "working", limit: 5 })).area?.id).toBe(areaId);
      const mine = await own.overview();
      expect(mine.work?.map((w) => w.id)).toEqual([WK]);
      expect(mine.work?.[0]).toMatchObject({ sessionId: workSession, title: "Invoices" });

      // report (work.report): with nothing next and no wait, as report_standing sends it; then with all of them.
      const first = await own.report(WK, { stands: "Read the ledger schema", next: null, hearNextAt: null, wait: null }, "call_report_1");
      expect(first.work).toMatchObject({ id: WK, stands: "Read the ledger schema" });
      const at = future(3 * 3_600_000);
      const second = await own.report(WK, { stands: "Half the invoices moved", next: "Move the rest", hearNextAt: at, wait: { line: "The nightly export", at }, aim: "All invoices in the new ledger" }, "call_report_2");
      expect(second.work).toMatchObject({ id: WK, stands: "Half the invoices moved", next: "Move the rest", aim: "All invoices in the new ledger", wait: { line: "The nightly export" } });
      expect(Date.parse(second.work!.hearNextAt!)).toBe(Date.parse(at));
      expect(Array.isArray(second.cleared ?? [])).toBe(true);

      // tell: to a piece of work (its session), to a session, and a hand-on of the person's words.
      const told = await area.tell({ id: "msg_1", to: WK, text: "The export moved to 02:00" }, "call_tell_1");
      expect(told).toMatchObject({ to: { kind: "work", id: WK, name: "Invoices" } });
      expect(["delivered", "queued", "digest"]).toContain(told.delivery);
      const handed = await area.tell({ id: "msg_2", to: workSession, text: "They want it by Friday", handOn: true, blocking: true, said: { session: areaSession, turn: TURN } }, "call_tell_2");
      expect(handed.to).toMatchObject({ kind: "session", id: workSession });
      await kit.org.drain();
      expect(kit.accepted.filter((a) => a.session === workSession).map((a) => a.input).join("\n")).toContain("The export moved to 02:00");

      // move (work.move), by the area's session, while nothing of it waits on the person.
      await area.move(WK, { areaId: other, why: "It is ledger work" }, "call_move");
      expect(one(sql, "SELECT area_id FROM work WHERE id = ?", WK)).toEqual({ area_id: other });

      // decided (work.decided).
      await own.decided(WK, { line: "Keep the old ids", why: "Reports join on them" }, "call_decided");
      expect(one<{ n: number }>(sql, "SELECT COUNT(*) AS n FROM op WHERE work_id = ? AND name = 'work.decided'", WK).n).toBe(1);

      // ask (ask.open) and withdraw (ask.withdraw): a choice with a recommendation, and something to provide.
      const asked = await own.ask("ask_0000000000000001", {
        kind: "choose", line: "Which ledger?", why: "Two exist",
        options: [{ id: "a", label: "The new one" }, { id: "b", label: "The old one", detail: "Until June" }], recommend: "a",
      }, "call_ask_1");
      expect(asked).toMatchObject({ open: 1 });
      expect(one(sql, "SELECT work_id, kind FROM ask WHERE id = 'ask_0000000000000001'")).toMatchObject({ work_id: WK, kind: "choose" });
      expect(await own.ask("ask_0000000000000002", { kind: "provide", line: "The export key", why: "To read the export", accepts: "text" }, "call_ask_2")).toMatchObject({ open: 2 });
      await own.withdraw("ask_0000000000000002", { why: "Found it in the vault" }, "call_withdraw");
      expect(one<{ n: number }>(sql, "SELECT COUNT(*) AS n FROM ask WHERE id = 'ask_0000000000000002' AND closed_at IS NULL").n).toBe(0);
      expect((await own.overview()).work?.[0]?.asks?.map((a) => a.id)).toEqual(["ask_0000000000000001"]);

      // startSession (session.start): a helper of the work's session; and rename of a session.
      const helper = await own.startSession({ sid: "cs_00000000000000aa", parent: workSession, task: "Check the totals", briefPath: "docs/work/1.md" }, "call_helper");
      expect(helper).toMatchObject({ sid: "cs_00000000000000aa" });
      expect(one(sql, "SELECT parent_session, work_id FROM session WHERE id = 'cs_00000000000000aa'")).toEqual({ parent_session: workSession, work_id: WK });
      await own.rename("cs_00000000000000aa", "Totals check", "call_rename_session");
      expect(one(sql, "SELECT title FROM session WHERE id = 'cs_00000000000000aa'")).toEqual({ title: "Totals check" });
      expect((await own.overview()).work?.[0]?.helpers?.map((h) => h.id)).toEqual(["cs_00000000000000aa"]);

      // addResult (result.add).
      const result = await own.addResult("res_0000000000000001", { sid: workSession, kind: "page", ref: "https://example.com/ledger", title: "Ledger notes" }, "call_result");
      expect(result).toMatchObject({ resultId: "res_0000000000000001" });

      // stop (session.stop): a helper by its id; the name comes back.
      const stopped = await own.stop("cs_00000000000000aa", { why: "Totals agree" }, "call_stop");
      expect(stopped).toMatchObject({ name: "Totals check" });

      // rename of work and of an area the agent may still name; holdTo (area.hold).
      await own.rename(WK, "Invoices to the new ledger", "call_rename_work");
      expect(one(sql, "SELECT title FROM work WHERE id = ?", WK)).toEqual({ title: "Invoices to the new ledger" });
      await area.holdTo(areaId, { heldTo: "Totals agree before anything ships" }, "call_hold");
      expect(one(sql, "SELECT held_to FROM area WHERE id = ?", areaId)).toEqual({ held_to: "Totals agree before anything ships" });
      // The person named this area, so its agent's rename is refused: the route and the body are right, and the refusal is a CloudError.
      const refusal = await area.rename(areaId, "Invoices", "call_rename_area").then(() => null, (e: unknown) => e);
      expect(refusal).toBeInstanceOf(CloudError);
      expect(refusal).toMatchObject({ code: "refused", reason: "user_set" });

      // notes and saveNotes (notes.save): read, save on the revision read, read back.
      const before = await area.notes(areaId);
      expect(before).toEqual({ rev: 0, text: "", spans: [] });
      const saved = await area.saveNotes(areaId, { baseRev: before.rev, text: "Ledger: the new one.\n" }, "call_notes");
      expect(saved.rev).toBe(1);
      const after = await area.notes(areaId);
      expect(after).toMatchObject({ rev: 1, text: "Ledger: the new one.\n" });
      // A save on a revision that has moved is refused, as save_notes expects.
      expect(await area.saveNotes(areaId, { baseRev: 0, text: "Other" }, "call_notes_stale").then(() => null, (e: unknown) => e)).toBeInstanceOf(CloudError);

      // With an ask open for the person the work is not an agent's to move (principle 7): `refused marked`.
      expect(await own.move(WK, { areaId }, "call_move_back").then(() => null, (e: unknown) => e)).toMatchObject({ code: "refused", reason: "marked" });

      // finish (work.finish), with the result it names: refused while an ask is open, with the asks named.
      const unfinished = (await own.finish(WK, { line: "Done" }, "call_finish_early").then(() => null, (e: unknown) => e)) as CloudError;
      expect(unfinished).toMatchObject({ code: "refused", reason: "open_asks" });
      expect(unfinished.body?.error?.asks).toEqual(["ask_0000000000000001"]);
      await own.withdraw("ask_0000000000000001", { why: "The person said which in passing" }, "call_withdraw_1");
      await own.finish(WK, { line: "All invoices are in the new ledger", result: "res_0000000000000001" }, "call_finish");
      expect(one<{ finished_at: number | null }>(sql, "SELECT finished_at FROM work WHERE id = ?", WK).finished_at).not.toBeNull();
      expect((await own.overview()).work?.[0]).toMatchObject({ state: "finished", finishLine: "All invoices are in the new ledger" });

      // Every request was answered by a route (no 404 from the table), and only the four refusals asked for were refused.
      expect(kit.sent.filter((s) => s.status === 404)).toEqual([]);
      expect(kit.sent.filter((s) => s.status >= 400).map((s) => s.path)).toEqual([`/work/areas/${areaId}/name`, `/work/areas/${areaId}/notes`, `/work/items/${WK}/area`, `/work/items/${WK}/finish`]);
    });
  });

  it("stop takes a piece of work for its session", async () => {
    await withSeam("runner-seam-stop", async (kit) => {
      const { areaId } = await did<{ areaId: string }>(kit, "area.create", { name: "Billing" });
      const { sessionId: areaSession } = await did<{ sessionId: string }>(kit, "area.open", { areaId });
      const area = kit.as(areaSession);
      const started = await area.startWork({ areaId, workId: WK, brief: "Move the invoices" }, "call_start");
      const stopped = await area.stop(WK, { why: "Not needed" }, "call_stop");
      expect(typeof stopped.name).toBe("string");
      expect(kit.sent.at(-1)).toEqual({ method: "POST", path: `/work/sessions/${WK}/stop`, status: 200 });
      expect(started.sessionId).toMatch(/^cs_/);
    });
  });
});
