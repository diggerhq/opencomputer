// Sending a message elsewhere (work 182): `say` takes it from the person, `route.answer` is where
// their actor says it goes, `route.confirm` and `route.correct` are the person's word on that; and
// `link.add`, the actor's note that two threads concern each other. How it runs: org/actor.ts.

import { byOf } from "../../../auth/principal.js";
import { actorOn, actorOwner, ask, deliver, hear, holdForConfirm, readRoute, takeBack, targetOf, wider, withdraw, type Person, type Route } from "../actor.js";
import { placeRefusal } from "../placement.js";
import { readSession } from "../records.js";
import { summaryOf, working } from "../summary.js";
import type { Tx } from "../tx.js";
import { isMember, seesSession, writesSession } from "../who-may.js";
import type { EdgeFacts } from "../contract.js";
import { isSid, isStr, optStr } from "./args.js";
import { Changes } from "./changes.js";
import { markDone } from "./done.js";
import { applied, refuse, type MutationFn, type MutationRefusal } from "./outcome.js";
import type { MutationName } from "./table.js";

const personOf = (edge: EdgeFacts): Person => ({ name: edge.person?.name ?? null, email: edge.person?.email ?? null });

const say: MutationFn = (tx, p, args, edge) => {
  if (!isStr(args.text, 100_000) || args.text.trim() === "") return refuse("invalid_request", "text");
  if (!isMember(p)) return refuse("forbidden");
  if (!actorOn(tx.sql, p.subject)) return refuse("refused", "actor_off");
  let from: Route["args"]["from"] = null;
  if (args.from !== undefined && args.from !== null) {
    const { sid, seq } = args.from as { sid?: unknown; seq?: unknown };
    if (!isSid(sid) || (seq !== undefined && seq !== null && !Number.isInteger(seq))) return refuse("invalid_request", "from");
    const s = readSession(tx.sql, sid);
    if (!s || !seesSession(tx.sql, p, s)) return refuse("not_found");
    from = { sid, seq: typeof seq === "number" ? seq : null };
  }
  return applied({ opId: ask(tx, p, personOf(edge), args.text, from).id });
};

/** The route `opId`, when it is `owner`'s. */
function routeOf(tx: Tx, owner: string | null, opId: unknown): Route | MutationRefusal {
  const r = typeof opId === "string" ? readRoute(tx.sql, opId) : null;
  return r && r.owner === owner ? r : refuse("not_found");
}

type Where = Parameters<typeof deliver>[2];
/** Where `args` says: `to` a thread, else a new one `under` one, else a new one at the top level. */
function whereOf(tx: Tx, owner: string, args: Record<string, unknown>): Where | MutationRefusal {
  if (args.to !== undefined && args.to !== null) {
    const to = targetOf(tx.sql, owner, args.to);
    return to ? { to } : refuse("not_found", "to");
  }
  if (args.under === undefined || args.under === null) return { under: null };
  const under = targetOf(tx.sql, owner, args.under);
  if (!under) return refuse("not_found", "under");
  const no = placeRefusal(tx.sql, null, under.id);
  return no ? refuse("refused", no) : { under };
}

const routeAnswer: MutationFn = (tx, p, args) => {
  if (!optStr(args.why, 200)) return refuse("invalid_request", "why");
  const owner = actorOwner(tx.sql, p);
  const r = routeOf(tx, owner, args.opId);
  if ("ok" in r) return r;
  if (r.args.state !== "asking") return refuse("refused", "too_late");
  const where = whereOf(tx, r.owner, args);
  if ("ok" in where) return where;
  const why = (args.why as string | undefined) || null;
  if ("to" in where) {
    if (where.to.id === r.args.from?.sid) return refuse("refused", "same_thread");
    if (working(summaryOf(where.to)) || wider(tx.sql, r, where.to)) {
      holdForConfirm(tx, r, where.to, why);
      return applied({ state: r.args.state });
    }
  }
  // Under a thread more people read: started on its own instead, and the person may move it.
  deliver(tx, r, "under" in where && where.under && wider(tx.sql, r, where.under) ? { under: null } : where, why);
  return applied({ state: r.args.state, sid: r.args.to });
};

const routeConfirm: MutationFn = (tx, p, args) => {
  const r = routeOf(tx, isMember(p) ? p.subject : null, args.opId);
  if ("ok" in r) return r;
  const to = targetOf(tx.sql, r.owner, r.args.to);
  if (r.args.state !== "confirm") return refuse("refused", "not_open");
  if (!to) return refuse("not_found", "to");
  deliver(tx, r, { to }, r.args.why);
  return applied({ sid: to.id, turnId: r.args.turnId });
};

/** "Not that": the person says where it goes, or (nothing said) that it is a thing of its own. */
const routeCorrect: MutationFn = (tx, p, args, edge) => {
  const r = routeOf(tx, isMember(p) ? p.subject : null, args.opId);
  if ("ok" in r) return r;
  // Back to the thread it was written in, which may be another person's that they write to.
  const source = args.to && args.to === r.args.from?.sid ? readSession(tx.sql, r.args.from.sid) : null;
  const where = source && source.role === null && writesSession(tx.sql, p, source) ? { to: source } : whereOf(tx, r.owner, args);
  if ("ok" in where) return where;
  const { to: was, started, state } = r.args;
  const old = was ? readSession(tx.sql, was) : null;
  const by = byOf(p);
  if ("to" in where && where.to.id === was && state === "sent") return applied({ sid: was, turnId: r.args.turnId });

  if (state === "sent" && started && old && !("to" in where)) {
    // The thread it started is right, its place is not: moved, with all it has done.
    const no = placeRefusal(tx.sql, old.id, where.under?.id ?? null);
    if (no) return refuse("refused", no);
    const ch = new Changes(tx, by);
    ch.set("session", old.id, { parent_session: where.under?.id ?? null, placed_by: by, position: tx.now });
    ch.op({ name: "thread.place", args: { sid: old.id, parent: where.under?.id ?? null }, sessionId: old.id, audience: old.audience });
  } else {
    if (state === "sent" && started && old && old.done_at === null) {
      // Done, not deleted: what it did stays, and Undo brings it back.
      // Stopped whether or not Org knows yet that the turn began: the same work is about to start elsewhere.
      withdraw(tx, r, old);
      tx.interrupt(old.id);
      const ch = new Changes(tx, by);
      markDone(ch, old, "sent elsewhere");
      ch.op({ name: "thread.done", args: { sid: old.id, outcome: "sent elsewhere" }, sessionId: old.id, audience: old.audience });
    } else takeBack(tx, r);
    deliver(tx, r, where, null);
  }
  const now = "to" in where ? `to ${where.to.id}` : where.under ? `to a new thread under ${where.under.id}` : "to a new thread at the top level";
  hear(tx, r.owner, { note: `They corrected where a message went. The message began "${r.args.text.slice(0, 200)}"; it had gone to ${was ?? "nowhere yet"}, and they sent it ${now}.` }, personOf(edge));
  return applied({ sid: r.args.to, turnId: r.args.turnId });
};

const linkAdd: MutationFn = (tx, p, args) => {
  if (!isStr(args.why, 200)) return refuse("invalid_request", "why");
  const owner = actorOwner(tx.sql, p);
  const s = owner ? targetOf(tx.sql, owner, args.sid) : null;
  const to = owner ? targetOf(tx.sql, owner, args.to) : null;
  if (!s || !to || s.id === to.id) return refuse("not_found");
  // Said once, whichever way round; an undone link is not made again.
  const held = tx.sql.exec("SELECT 1 FROM op WHERE name = 'link' AND ((session_id = ? AND json_extract(args, '$.to') = ?) OR (session_id = ? AND json_extract(args, '$.to') = ?)) LIMIT 1", s.id, to.id, to.id, s.id);
  if (held.length > 0) return refuse("refused", "linked");
  const op = new Changes(tx, byOf(p)).op({ name: "link", args: { to: to.id, why: args.why }, sessionId: s.id, audience: `member:${owner}` });
  return applied({ op });
};

export const ROUTE_MUTATIONS = {
  say,
  "route.answer": routeAnswer,
  "route.confirm": routeConfirm,
  "route.correct": routeCorrect,
  "link.add": linkAdd,
} satisfies Partial<Record<MutationName, MutationFn>>;
