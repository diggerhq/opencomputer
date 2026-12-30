import { describe, expect, it } from "vitest";
import * as d from "./derive.js";
import type { NeedRow, NoteRow, PlaceRow, ProposalRow, ReadRow, SessionRow } from "./feed-rows.js";
import { THREAD_DEPTH_MAX } from "./mutation-table.js";

const ME = "usr_me";
const OTHER = "usr_other";

type T = d.ThreadIn & { title?: string; lastActiveAt?: string; lastSeq?: number };

let n = 0;
function thread(id: string, o: Partial<T> = {}): T {
  return { id, owner: { id: ME }, status: "idle", asks: [], lastTurn: null, inbox: [], parentSession: null, position: ++n, doneAt: null, earlierAt: null, thingSince: null, keep: false, ...o };
}
const need = (id: string, sessionId: string, o: Partial<d.NeedIn> = {}): d.NeedIn => ({ id, sessionId, state: "open", what: `q ${id}`, holds: null, atSeq: 5, atCall: `call_${id}`, createdAt: "2026-01-01T00:00:00Z", ...o });
const note = (id: string, sessionId: string, atSeq: number, o: Partial<d.NoteIn> = {}): d.NoteIn => ({ id, sessionId, what: `note ${id}`, atSeq, atCall: `call_${id}`, ...o });
const finishOf = (sid: string, o: Partial<d.ProposalIn> = {}): d.ProposalIn => ({ id: `prop_${sid}`, type: "done", target: sid, by: `agent:${sid}`, state: "open", atSeq: 9, atCall: `call_done_${sid}`, ...o });
const read = (sessionId: string, readSeq: number, member = ME): d.ReadIn => ({ member, sessionId, readSeq });
const failedTurn = { id: "turn_f", status: "failed", endedAt: "2026-01-02T00:00:00Z" };
const ids = (ts: readonly { id: string }[]) => ts.map((t) => t.id);

describe("the inputs", () => {
  it("takes the feed's rows as they are", () => {
    const rows = (s: SessionRow[], needs: NeedRow[], notes: NoteRow[], proposals: ProposalRow[], reads: ReadRow[]) => d.index({ threads: s, needs, notes, proposals, reads });
    const ix = rows([], [], [], [], []);
    const back: SessionRow | undefined = ix.threads.get("x");
    expect(back).toBeUndefined();
    const place = (s: SessionRow, p: PlaceRow): SessionRow => d.placed(s, p);
    expect(typeof place).toBe("function");
  });
});

describe("a bot's conversations (design 028 3.3)", () => {
  it("beneath a thread that is no longer a bot, it is an ordinary thread that keeps its key", () => {
    const ix = d.index({ threads: [thread("was", { bot: false }), thread("talk", { parentSession: "was", conversation: "user:usr_me" })] });
    expect([d.isConversation(ix, "talk"), d.botOf(ix, "talk")]).toEqual([false, null]);
  });

  it("a member's conversation is the one under their key, and no conversation is listed under the bot (8.1)", () => {
    const ix = d.index({
      threads: [
        thread("bot", { bot: true }),
        thread("mine", { parentSession: "bot", conversation: "user:usr_me" }),
        thread("theirs", { parentSession: "bot", conversation: "user:usr_other" }),
        thread("work", { parentSession: "bot" }),
        thread("plain"),
        thread("kept", { parentSession: "plain", conversation: "user:usr_me" }),
      ],
    });
    expect(d.conversationOf(ix, "bot", "usr_me")?.id).toBe("mine");
    expect(d.conversationOf(ix, "bot", "usr_none")).toBeNull();
    expect(d.conversationOf(ix, "plain", "usr_me")).toBeNull();
    expect(d.threadsUnder(ix, "bot").open.map((t) => t.id)).toEqual(["work"]);
    // Beneath a thread that is not a bot it is an ordinary thread, and listed.
    expect(d.threadsUnder(ix, "plain").open.map((t) => t.id)).toEqual(["kept"]);
  });
});

describe("a conversation on home (design 028 8.1)", () => {
  // The bot's owner owns every conversation; whose it is on home is its key's member.
  const ix = () =>
    d.index({
      threads: [
        thread("bot", { bot: true }),
        thread("mine", { parentSession: "bot", conversation: `user:${ME}` }),
        thread("theirs", { parentSession: "bot", conversation: `user:${OTHER}`, status: "running" }),
        thread("work", { parentSession: "bot" }),
      ],
      needs: [need("nd_mine", "mine"), need("nd_theirs", "theirs"), need("nd_work", "work")],
      notes: [note("nt_theirs", "theirs", 4)],
    });
  it("a need in a member's conversation is on that member's home, not on the owner's", () => {
    expect(d.homeOf(ix(), ME).needsYou.map((r) => r.id).sort()).toEqual(["nd_mine", "nd_work"]);
    expect(d.homeOf(ix(), OTHER).needsYou.map((r) => r.id)).toEqual(["nd_theirs"]);
  });
  it("what is new in a member's conversation is theirs to look at, under the bot", () => {
    expect(d.homeOf(ix(), ME).toLookAt).toEqual([]);
    expect(d.homeOf(ix(), OTHER).toLookAt.map((r) => [r.topId, r.note.id])).toEqual([["bot", "nt_theirs"]]);
  });
  it("a question of another's published bot is on the home of the one it asks, who is sent it without its thread", () => {
    const ix = d.index({ threads: [], needs: [need("nd_asked", "talk", { asks: ME }), need("nd_answered", "talk", { asks: ME, state: "answered" })] });
    expect(d.homeOf(ix, ME).needsYou.map((r) => [r.id, r.threadId, r.topId])).toEqual([["nd_asked", "talk", "talk"]]);
  });
  it("a need that is here before its thread is on nobody's home unless it asks them", () => {
    const ix = d.index({ threads: [], needs: [need("nd_shared", "early", { asks: null }), need("nd_other", "early", { asks: OTHER }), need("nd_older", "early")] });
    expect(d.homeOf(ix, ME).needsYou).toEqual([]);
  });
  it("a conversation with another's published bot is its member's when the bot is not among the rows, under any key", () => {
    const talks = [thread("talk", { parentSession: "gone", conversation: `user:${ME}`, owner: { id: OTHER } }), thread("ticket", { parentSession: "gone", conversation: `user:${ME}:ticket-1`, owner: { id: OTHER } })];
    const ix = d.index({ threads: talks });
    expect(talks.map((t) => d.holderOf(ix, t))).toEqual([ME, ME]);
  });
  it("a published bot's conversation in Slack is whose its row says: a channel's thread nobody's, a direct message its person's", () => {
    const talks = ([["slack:T1:C1:100.1", null], ["slack:T1:D1", OTHER]] as const).map(([conversation, holder]) => thread(conversation, { parentSession: "bot", conversation, holder, status: "running" }));
    const ix = d.index({ threads: [thread("bot", { bot: true }), ...talks], needs: talks.map((t) => need(`nd_${t.id}`, t.id)), notes: talks.map((t) => note(`nt_${t.id}`, t.id, 4)) });
    expect(talks.map((t) => d.holderOf(ix, t))).toEqual([null, OTHER]);
    expect([d.homeOf(ix, ME).needsYou, d.homeOf(ix, ME).toLookAt]).toEqual([[], []]);
  });
});

describe("things and threads (3.2)", () => {
  it("a thing is a top-level thread with thingSince set; otherwise it is loose; a child is neither", () => {
    const ix = d.index({ threads: [thread("a", { thingSince: "t" }), thread("b"), thread("c", { parentSession: "a", thingSince: "t" })] });
    expect([d.isTopLevel(ix, "a"), d.isThing(ix, "a"), d.isLoose(ix, "a")]).toEqual([true, true, false]);
    expect([d.isTopLevel(ix, "b"), d.isThing(ix, "b"), d.isLoose(ix, "b")]).toEqual([true, false, true]);
    expect([d.isTopLevel(ix, "c"), d.isThing(ix, "c"), d.isLoose(ix, "c")]).toEqual([false, false, false]);
  });

  it("children, descendants, ancestors, top and depth", () => {
    const ix = d.index({ threads: [thread("a"), thread("b", { parentSession: "a", position: 1 }), thread("c", { parentSession: "a", position: 2 }), thread("e", { parentSession: "c" })] });
    expect(ids(d.childrenOf(ix, "a"))).toEqual(["c", "b"]);
    expect(ids(d.descendantsOf(ix, "a"))).toEqual(["c", "e", "b"]);
    expect(ids(d.ancestorsOf(ix, "e"))).toEqual(["c", "a"]);
    expect([d.topOf(ix, "e"), d.topOf(ix, "a"), d.depthOf(ix, "e"), d.depthOf(ix, "a")]).toEqual(["a", "a", 3, 1]);
  });

  it("a thread whose parent is not among the rows is listed top-level, never lost", () => {
    const ix = d.index({ threads: [thread("c", { parentSession: "gone" })] });
    expect(d.isTopLevel(ix, "c")).toBe(true);
    expect(ids(d.listOf(ix).loose)).toEqual(["c"]);
  });

  it("refuses a move into itself or under itself (cycle) and past the depth cap (too_deep)", () => {
    const ix = d.index({ threads: [thread("a"), thread("b", { parentSession: "a" }), thread("c", { parentSession: "b" }), thread("x"), thread("y", { parentSession: "x" })] });
    expect(d.placeRefusal(ix, "a", "a", THREAD_DEPTH_MAX)).toBe("cycle");
    expect(d.placeRefusal(ix, "a", "c", THREAD_DEPTH_MAX)).toBe("cycle");
    expect(d.placeRefusal(ix, "y", "c", THREAD_DEPTH_MAX)).toBe("too_deep");
    expect(d.placeRefusal(ix, "x", "b", THREAD_DEPTH_MAX)).toBe("too_deep");
    expect(d.placeRefusal(ix, "y", "b", THREAD_DEPTH_MAX)).toBeNull();
    expect(d.placeRefusal(ix, "c", null, THREAD_DEPTH_MAX)).toBeNull();
  });

  it("reads placement from the place row of a server that has not moved it onto the session", () => {
    const old: d.ThreadIn = { id: "a", owner: { id: ME }, status: "idle", asks: [], lastTurn: null };
    const p = d.placed(old, { parentSession: null, position: 7, doneAt: 3, earlierAt: null, keep: true });
    expect([p.position, p.doneAt, p.keep]).toEqual([7, 3, true]);
    const migrated = thread("b", { position: 2 });
    expect(d.placed(migrated, { position: 9, doneAt: 1, earlierAt: null, keep: true })).toBe(migrated);
  });
});

describe("needs you and the state shown (3.2)", () => {
  const working = { status: "running" };

  it("an agent's or the platform's refused turn needs you only when it is yours to fix (work 207)", () => {
    const e = (id: string, by: string, error: string | null, s: number) => ({ id, kind: "turn", by, at: `2026-01-01T00:00:0${s}Z`, error });
    const ix = d.index({
      threads: [
        thread("agent", { inbox: [e("in_1", "agent:cs_x", "unavailable", 1)] }),
        thread("platform", { inbox: [e("in_1", "platform", "computer_unavailable", 1)] }),
        thread("credits", { inbox: [e("in_1", "agent:cs_x", "insufficient_credits", 1)] }),
        thread("person_under", { inbox: [e("in_1", "user:usr_me", "unavailable", 1), e("in_2", "agent:cs_x", "unavailable", 2)] }),
      ],
    });
    expect(["agent", "platform", "credits", "person_under"].map((id) => d.needsYou(ix, id))).toEqual([false, false, true, true]);
  });

  it("needs you: an open need, an open harness ask, a failed last turn, a refused newest input", () => {
    const refused = [{ id: "in_1", kind: "turn", at: "2026-01-01T00:00:01Z", error: "credits" }];
    const ix = d.index({
      threads: [
        thread("need"),
        thread("ask", { asks: [{ id: "ask_1", status: "open" }] }),
        thread("failed", { lastTurn: failedTurn }),
        thread("refused", { inbox: refused }),
        thread("answered", { asks: [{ id: "ask_2", status: "answered" }], lastTurn: { id: "t", status: "completed" } }),
        thread("accepted_later", { inbox: [...refused, { id: "in_2", kind: "turn", at: "2026-01-01T00:00:02Z", error: null }] }),
      ],
      needs: [need("nd_1", "need"), need("nd_2", "answered", { state: "answered" })],
    });
    expect(["need", "ask", "failed", "refused", "answered", "accepted_later"].map((id) => d.needsYou(ix, id))).toEqual([true, true, true, true, false, false]);
    expect(d.blocked(thread("x"), 1)).toBe(true);
    expect(d.blocked(thread("x"), 0)).toBe(false);
  });

  it("finished, not confirmed: an open done proposal the thread raised on itself, and no other", () => {
    const ix = d.index({
      threads: [thread("a"), thread("b"), thread("c"), thread("p")],
      proposals: [finishOf("a"), finishOf("b", { by: "agent:p" }), finishOf("c", { state: "dismissed" })],
    });
    expect(["a", "b", "c"].map((id) => d.isFinished(ix, id))).toEqual([true, false, false]);
  });

  it("shows the first state that applies: Done, needs you, finished, working, Earlier, idle", () => {
    const all = { doneAt: "t", lastTurn: failedTurn, ...working, earlierAt: "t" };
    const ix = d.index({
      threads: [thread("done", all), thread("needs", { ...all, doneAt: null }), thread("finished", { ...working, earlierAt: "t" }), thread("working", { ...working, earlierAt: "t" }), thread("earlier", { earlierAt: "t" }), thread("idle")],
      proposals: [finishOf("done"), finishOf("needs"), finishOf("finished")],
    });
    expect(["done", "needs", "finished", "working", "earlier", "idle"].map((id) => d.stateOf(ix, id))).toEqual(["done", "needs_you", "finished", "working", "earlier", "idle"]);
  });

  it("a thread with running subagents is working after its turn ended", () => {
    expect(d.isWorking(thread("a", { subagents: [{}] }))).toBe(true);
    expect(d.isWorking(thread("a", { subagents: [] }))).toBe(false);
  });

  it("the line under a thing counts its open descendants at every depth", () => {
    const ix = d.index({
      threads: [
        thread("a"),
        thread("w1", { parentSession: "a", ...working }),
        thread("w2", { parentSession: "w1", ...working }),
        thread("n", { parentSession: "a", lastTurn: failedTurn }),
        thread("f", { parentSession: "a" }),
        thread("gone", { parentSession: "a", ...working, doneAt: "t" }),
        thread("idle", { parentSession: "a" }),
      ],
      proposals: [finishOf("f")],
    });
    expect(d.lineUnder(ix, "a")).toEqual({ working: 2, needsYou: 1, finished: 1 });
    expect(d.lineText(d.lineUnder(ix, "a"))).toBe("2 working · 1 needs you · 1 finished");
    expect(d.lineText({ working: 0, needsYou: 0, finished: 3 })).toBe("3 finished");
    expect(d.lineText({ working: 0, needsYou: 0, finished: 0 })).toBe("");
  });
});

describe("the list (4.1)", () => {
  it("groups the top-level threads: Things, Loose, Earlier, Done, each thread in exactly one", () => {
    const ix = d.index({
      threads: [thread("thing", { thingSince: "t" }), thread("loose"), thread("aged", { earlierAt: "t", thingSince: "t" }), thread("done", { doneAt: "t", earlierAt: "t" }), thread("child", { parentSession: "thing" }), thread("theirs", { owner: { id: OTHER } })],
    });
    const list = d.listOf(ix, ME);
    expect([ids(list.things), ids(list.loose), ids(list.earlier), ids(list.done)]).toEqual([["thing"], ["loose"], ["aged"], ["done"]]);
    expect(ids(d.listOf(ix).loose)).toEqual(["theirs", "loose"]);
  });

  it("folds a thing's finished threads apart from its open ones", () => {
    const ix = d.index({
      threads: [thread("a"), thread("o", { parentSession: "a" }), thread("f1", { parentSession: "a" }), thread("f2", { parentSession: "a" }), thread("x", { parentSession: "a", doneAt: "t" })],
      proposals: [finishOf("f1"), finishOf("f2")],
    });
    const under = d.threadsUnder(ix, "a");
    expect([ids(under.open), ids(under.finished), ids(under.done)]).toEqual([["o"], ["f2", "f1"], ["x"]]);
  });

  it("Done closes every open thread under it and names how many are working; a message reopens it and its Done ancestors only", () => {
    const ix = d.index({
      threads: [thread("a", { doneAt: "t" }), thread("b", { parentSession: "a", doneAt: "t" }), thread("c", { parentSession: "b", doneAt: "t" }), thread("sib", { parentSession: "a", doneAt: "t" }), thread("p"), thread("q", { parentSession: "p", status: "running" }), thread("r", { parentSession: "q" }), thread("s", { parentSession: "p", doneAt: "t" })],
    });
    const closed = d.closedByDone(ix, "p");
    expect([ids(closed.threads), closed.working]).toEqual([["q", "r"], 1]);
    expect(ids(d.reopenedBy(ix, "c"))).toEqual(["c", "b", "a"]);
  });

  it("may age only a thread with nothing open on or under it (5.9)", () => {
    const base = { lastAgentSeq: 4 };
    const ix = d.index({
      threads: [
        thread("ok", base),
        thread("kept", { ...base, keep: true }),
        thread("unread", { lastAgentSeq: 9 }),
        thread("working", { ...base, status: "running" }),
        thread("proposed", base),
        thread("parent", base),
        thread("openchild", { ...base, parentSession: "parent" }),
        thread("parent2", base),
        thread("agedchild", { ...base, parentSession: "parent2", earlierAt: "t" }),
        thread("finishedchild", { ...base, parentSession: "parent2", earlierAt: null }),
      ],
      proposals: [finishOf("proposed"), finishOf("finishedchild")],
      reads: ["ok", "kept", "unread", "working", "proposed", "parent", "openchild", "parent2", "agedchild", "finishedchild"].map((id) => read(id, 4)),
    });
    expect(["ok", "kept", "unread", "working", "proposed", "parent", "openchild", "finishedchild"].map((id) => d.mayAge(ix, id))).toEqual([true, false, false, false, false, false, true, true]);
  });
});

describe("home (4.2)", () => {
  it("Needs you: one row for each open need, open harness ask or failure on a thread the person owns, at any depth", () => {
    const ix = d.index({
      threads: [
        thread("top", { position: 10, thingSince: "t" }),
        thread("child", { parentSession: "top", asks: [{ id: "ask_1", status: "open", turnId: "turn_1" }], lastTurn: failedTurn }),
        thread("theirs", { owner: { id: OTHER }, lastTurn: failedTurn }),
        thread("closed", { doneAt: "t", lastTurn: failedTurn }),
      ],
      needs: [need("nd_1", "top", { holds: "the deploy" }), need("nd_2", "top", { atSeq: 8 }), need("nd_3", "child"), need("nd_4", "theirs")],
    });
    const rows = d.homeOf(ix, ME).needsYou;
    expect(rows.map((r) => [r.kind, r.id, r.threadId, r.topId])).toEqual([
      ["need", "nd_1", "top", "top"],
      ["need", "nd_2", "top", "top"],
      ["need", "nd_3", "child", "top"],
      ["ask", "ask_1", "child", "top"],
      ["failure", "turn_f", "child", "top"],
    ]);
    expect(rows[0]).toMatchObject({ what: "q nd_1", holds: "the deploy", atSeq: 5, atCall: "call_nd_1" });
    expect(d.homeOf(ix, OTHER).needsYou.map((r) => r.id)).toEqual(["nd_4", "turn_f"]);
  });

  it("Suggested: open proposals on the person's top-level threads; a child's finish shows on its parent's page and never on home", () => {
    const ix = d.index({
      threads: [thread("top"), thread("child", { parentSession: "top" }), thread("theirs", { owner: { id: OTHER } })],
      proposals: [finishOf("top"), finishOf("child"), finishOf("theirs"), { id: "prop_move", type: "move", target: "top", by: "agent:child", state: "open" }, finishOf("top", { id: "prop_old", state: "accepted" })],
    });
    const home = d.homeOf(ix, ME);
    expect(home.suggested.map((s) => [s.proposal.id, s.threadId, s.raisedIn])).toEqual([
      ["prop_top", "top", "top"],
      ["prop_move", "top", "child"],
    ]);
    expect(ids(d.threadsUnder(ix, "top").finished)).toEqual(["child"]);
    expect(d.stateOf(ix, "child")).toBe("finished");
  });

  it("To look at: one row per top-level thread with unseen notes anywhere under it, the newest note's line and a count", () => {
    const ix = d.index({
      threads: [thread("top", { position: 2 }), thread("child", { parentSession: "top" }), thread("grand", { parentSession: "child" }), thread("other", { position: 1 }), thread("seen")],
      notes: [
        note("nt_1", "top", 3, { createdAt: "2026-01-01T00:00:00Z" }),
        note("nt_2", "top", 12, { createdAt: "2026-01-03T00:00:00Z" }),
        note("nt_3", "grand", 2, { createdAt: "2026-01-04T00:00:00Z" }),
        note("nt_4", "child", 40, { createdAt: "2026-01-02T00:00:00Z" }),
        note("nt_5", "other", 1),
        note("nt_6", "seen", 4),
      ],
      reads: [read("top", 5), read("seen", 4), read("grand", 99, OTHER)],
    });
    const rows = d.homeOf(ix, ME).toLookAt;
    expect(rows.map((r) => [r.topId, r.note.id, r.note.sessionId, r.count])).toEqual([
      ["top", "nt_3", "grand", 3],
      ["other", "nt_5", "other", 1],
    ]);
  });

  it("a note is seen once its thread is read past it, and there is no other seen state (5.3)", () => {
    const rows = { threads: [thread("a")], notes: [note("nt_1", "a", 7)] };
    expect(d.homeOf(d.index({ ...rows, reads: [read("a", 6)] }), ME).toLookAt).toHaveLength(1);
    expect(d.homeOf(d.index({ ...rows, reads: [read("a", 7)] }), ME).toLookAt).toHaveLength(0);
  });

  it("every section is absent when there is nothing in it", () => {
    expect(d.homeOf(d.index({ threads: [thread("a"), thread("b", { status: "running" })] }), ME)).toEqual({ needsYou: [], suggested: [], toLookAt: [] });
  });
});

describe("the guarantees of design 026, section 2, that rows can show", () => {
  it("1: every item on home names its thread and the call that raised it", () => {
    const ix = d.index({
      threads: [thread("a"), thread("b", { parentSession: "a", asks: [{ id: "call_ask", status: "open", turnId: "turn_2" }], lastTurn: failedTurn })],
      needs: [need("nd_1", "b")],
      notes: [note("nt_1", "b", 6)],
      proposals: [finishOf("a")],
    });
    const home = d.homeOf(ix, ME);
    for (const r of home.needsYou) {
      expect(ix.threads.has(r.threadId)).toBe(true);
      // A need by its call, an ask by its own id (the id of the gated call), a failure by its turn.
      expect(r.kind === "failure" ? r.turnId : r.atCall).toBeTruthy();
    }
    expect(home.needsYou.map((r) => r.kind)).toEqual(["need", "ask", "failure"]);
    expect(home.suggested.map((s) => [s.raisedIn, s.proposal.atSeq, s.proposal.atCall])).toEqual([["a", 9, "call_done_a"]]);
    expect(home.toLookAt.map((r) => [r.note.sessionId, r.note.atSeq, r.note.atCall])).toEqual([["b", 6, "call_nt_1"]]);
  });

  it("2: no silent stop. A failed last turn or a refused newest input puts the thread in Needs you with no row written", () => {
    const ix = d.index({
      threads: [thread("failed", { lastTurn: failedTurn }), thread("refused", { parentSession: "failed", inbox: [{ id: "in_1", kind: "turn", at: "2026-01-01T00:00:01Z", error: "agent_turn_limit", message: "This thread has reached its limit." }] })],
    });
    expect(d.homeOf(ix, ME).needsYou.map((r) => [r.kind, r.threadId, r.what])).toEqual([
      ["failure", "failed", null],
      ["refused", "refused", "This thread has reached its limit."],
    ]);
    expect([d.stateOf(ix, "failed"), d.stateOf(ix, "refused")]).toEqual(["needs_you", "needs_you"]);
  });

  it("3: a need waits. It stays in Needs you while open, whatever its thread does, and leaves only when answered, withdrawn or void", () => {
    const at = (state: string, o: Partial<T> = {}) => d.homeOf(d.index({ threads: [thread("a", o)], needs: [need("nd_1", "a", { state })] }), ME).needsYou.length;
    expect(at("open")).toBe(1);
    expect(at("open", { status: "running", lastTurn: { id: "t", status: "completed" }, earlierAt: "t" })).toBe(1);
    expect([at("answered"), at("withdrawn"), at("void")]).toEqual([0, 0, 0]);
  });

  it("3: a thread with an open need still shows the work it does not hold", () => {
    const ix = d.index({ threads: [thread("a"), thread("w", { parentSession: "a", status: "running" })], needs: [need("nd_1", "a")] });
    expect(d.stateOf(ix, "a")).toBe("needs_you");
    expect(d.lineUnder(ix, "a").working).toBe(1);
  });

  it("4: nothing waiting on the person is hidden. An open need, a top-level open proposal or an unseen note keeps a thread out of Earlier", () => {
    const aged = { earlierAt: "t", lastAgentSeq: 0 };
    const ix = d.index({
      threads: [thread("need", aged), thread("proposal", aged), thread("note", aged), thread("nothing", aged), thread("child", { ...aged, parentSession: "nothing" })],
      needs: [need("nd_1", "need")],
      proposals: [{ id: "prop_m", type: "move", target: "proposal", by: "agent:proposal", state: "open" }, finishOf("child")],
      notes: [note("nt_1", "note", 3)],
    });
    for (const id of ["need", "proposal", "note"]) {
      expect(d.waitsOnPerson(ix, id)).toBe(true);
      expect(d.isEarlier(ix, id)).toBe(false);
      expect(d.stateOf(ix, id)).not.toBe("earlier");
    }
    expect(ids(d.listOf(ix).earlier)).toEqual(["nothing"]);
    // A finished child does not block ageing (5.4).
    expect([d.waitsOnPerson(ix, "child"), d.isEarlier(ix, "child")]).toEqual([false, true]);
    const fresh = d.index({ threads: [thread("a")], needs: [need("nd_1", "a")] });
    expect(d.mayAge(fresh, "a")).toBe(false);
  });

  it("7: the list is ordered by position and never by activity", () => {
    const quiet = [thread("a", { position: 3 }), thread("b", { position: 2 }), thread("c", { position: 1 }), thread("b1", { parentSession: "b", position: 2 }), thread("b2", { parentSession: "b", position: 1 })];
    const busy = quiet.map((t) => (t.id === "c" || t.id === "b2" ? { ...t, status: "running", lastActiveAt: "2099-01-01T00:00:00Z", lastSeq: 9999, lastAgentSeq: 9999, lastTurn: failedTurn } : t));
    const order = (ts: T[]) => {
      const ix = d.index({ threads: ts, notes: [note("nt_1", "c", 5)], needs: [need("nd_1", "b2")] });
      return [ids(d.listOf(ix).loose), ids(d.childrenOf(ix, "b"))];
    };
    expect(order(busy)).toEqual(order(quiet));
    expect(order(busy.slice().reverse())).toEqual([["a", "b", "c"], ["b1", "b2"]]);
  });

  it("7: equal positions fall to the id, so the order never depends on the order rows arrived in", () => {
    const ts = [thread("b", { position: 1 }), thread("a", { position: 1 }), thread("c", { position: 1 })];
    expect(ids(d.listOf(d.index({ threads: ts })).loose)).toEqual(["a", "b", "c"]);
    expect(ids(d.listOf(d.index({ threads: ts.reverse() })).loose)).toEqual(["a", "b", "c"]);
  });

  it("7: a row changes group once, when its thread becomes a thing, and no state moves it back", () => {
    const groupOf = (o: Partial<T>) => {
      const list = d.listOf(d.index({ threads: [thread("a", o)] }));
      return list.things.length ? "things" : list.loose.length ? "loose" : "other";
    };
    expect(groupOf({})).toBe("loose");
    expect(groupOf({ status: "running", lastTurn: failedTurn })).toBe("loose");
    expect(groupOf({ thingSince: "t" })).toBe("things");
    expect(groupOf({ thingSince: "t", status: "running", lastTurn: failedTurn })).toBe("things");
  });

  it("7: home follows the list's order, not the order things happened in", () => {
    const ix = d.index({
      threads: [thread("old", { position: 1 }), thread("new", { position: 2 })],
      needs: [need("nd_new", "new", { createdAt: "2026-01-01T00:00:00Z" }), need("nd_old", "old", { createdAt: "2026-06-01T00:00:00Z" })],
      notes: [note("nt_old", "old", 50, { createdAt: "2026-06-01T00:00:00Z" }), note("nt_new", "new", 1, { createdAt: "2026-01-01T00:00:00Z" })],
    });
    const home = d.homeOf(ix, ME);
    expect(home.needsYou.map((r) => r.threadId)).toEqual(["new", "old"]);
    expect(home.toLookAt.map((r) => r.topId)).toEqual(["new", "old"]);
  });
});
