// Sending a message elsewhere (work 182): `say` takes it from the person, `route.answer` is where
// their actor says it goes, `route.confirm` and `route.correct` are the person's word on that. A
// message about the threads themselves is answered by `work.edit` (edit.ts). How it runs: org/actor.ts.

import { byOf, type Principal } from "../../../auth/principal.js";
import { actorOwner, ask, correction, deliver, holdForConfirm, nameOf, readRoute, takeBack, targetOf, wider, withdraw, type Person, type Route, type RouteEdit } from "../actor.js";
import { claim, type AttachmentMeta } from "../attachments.js";
import { isId } from "../../../ids/session-ids.js";
import { placeRefusal } from "../placement.js";
import { readSession } from "../records.js";
import type { Tx } from "../tx.js";
import { isMember, seesSession, writesSession } from "../who-may.js";
import type { EdgeFacts } from "../contract.js";
import { isSid, isStr, optStr } from "./args.js";
import { Changes } from "./changes.js";
import { markDone } from "./done.js";
import { applied, refuse, type MutationFn, type MutationRefusal } from "./outcome.js";
import { runMutation } from "./run.js";
import type { MutationName } from "./table.js";

/** As a turn's (http/api/session-input.ts ATTACHMENTS_PER_MESSAGE_MAX). */
const FILES_MAX = 10;

const personOf = (edge: EdgeFacts): Person => ({ name: edge.person?.name ?? null, email: edge.person?.email ?? null });

const say: MutationFn = (tx, p, args, edge) => {
  if (!isStr(args.text, 100_000) || args.text.trim() === "") return refuse("invalid_request", "text");
  if (!isMember(p)) return refuse("forbidden");
  let from: Route["args"]["from"] = null;
  if (args.from !== undefined && args.from !== null) {
    const { sid, seq } = args.from as { sid?: unknown; seq?: unknown };
    if (!isSid(sid) || (seq !== undefined && seq !== null && !Number.isInteger(seq))) return refuse("invalid_request", "from");
    const s = readSession(tx.sql, sid);
    if (!s || !seesSession(tx.sql, p, s)) return refuse("not_found");
    from = { sid, seq: typeof seq === "number" ? seq : null };
  }
  // The draft's files (work 126) go with it: uploaded for the thread it was written in, moved where it is delivered.
  let files: AttachmentMeta[] = [];
  if (args.attachments !== undefined && args.attachments !== null) {
    const ids = args.attachments;
    if (!Array.isArray(ids) || ids.length > FILES_MAX || !ids.every((id) => isId("at", id))) return refuse("invalid_request", "attachments");
    if (ids.length) {
      if (!from) return refuse("invalid_request", "attachments");
      const claimed = claim(tx.sql, tx.now, p, from.sid, ids as string[]);
      if (!claimed.ok) return refuse(claimed.code === "attachment_not_ready" || claimed.code === "attachment_in_use" ? "refused" : "not_found", "attachments");
      files = claimed.attachments;
    }
  }
  return applied({ opId: ask(tx, p, personOf(edge), args.text, from, files).id });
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
    if (wider(tx.sql, r, where.to)) {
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

/** What the actor did instead of delivering is undone, but for what was changed since, which is as the person wants it; what it offered is dismissed. */
function takeBackEdit(tx: Tx, p: Principal, edit: RouteEdit | undefined): void {
  if (edit?.op) runMutation(tx, p, "undo", { opId: edit.op, resolution: "rest" });
  for (const o of edit?.offers ?? []) if (!o.held) runMutation(tx, p, "proposal.dismiss", { proposalId: o.proposalId });
}

/** "Not that": the person says where it goes, or (nothing said) that it is a thing of its own. */
const routeCorrect: MutationFn = (tx, p, args) => {
  const r = routeOf(tx, isMember(p) ? p.subject : null, args.opId);
  if ("ok" in r) return r;
  // Back to the thread it was written in, which may be another person's that they write to.
  const source = args.to && args.to === r.args.from?.sid ? readSession(tx.sql, r.args.from.sid) : null;
  const where = source && source.role === null && writesSession(tx.sql, p, source) ? { to: source } : whereOf(tx, r.owner, args);
  if ("ok" in where) return where;
  const { to: was, started, state, edit } = r.args;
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
    } else if (state === "arranged") takeBackEdit(tx, p, edit);
    else takeBack(tx, r);
    deliver(tx, r, where, null);
  }
  const named = (id: string) => {
    const s = readSession(tx.sql, id);
    return s ? `${id} "${nameOf(s).slice(0, 80)}"` : id;
  };
  const now = "to" in where ? `to ${named(where.to.id)}` : where.under ? `to a new thread under ${named(where.under.id)}` : "to a new thread at the top level";
  const had = state === "arranged" ? `you took it as about their threads (${edit?.did ?? "nothing done yet"})` : was ? `it had gone to ${named(was)}` : "it had gone nowhere yet";
  correction(tx, r.owner, `The message "${r.args.text.slice(0, 200)}": ${had}, and they sent it ${now}.`);
  return applied({ sid: r.args.to, turnId: r.args.turnId });
};

export const ROUTE_MUTATIONS = {
  say,
  "route.answer": routeAnswer,
  "route.confirm": routeConfirm,
  "route.correct": routeCorrect,
} satisfies Partial<Record<MutationName, MutationFn>>;
