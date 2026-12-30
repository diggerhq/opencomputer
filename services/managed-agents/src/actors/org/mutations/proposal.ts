// `proposal.create`, `proposal.accept`, `proposal.dismiss` (spec 39, 19.2; design 026 5.4, 5.5).
//
// `args` by kind, all on a thread: `done` `{ outcome? }`; `move` `{ parent }` (the thread to go
// under, or null); `edit` `{ baseRev, text }` on the top-level thread whose Doc it is
// (written by `doc.save`; who wrote which lines is worked out on accept, `spansOnAccept`). `wrap` made a track, and is refused. A `trk_` target, or a `move`'s
// `trackId`, from an older client names the thread that track became.
//
// A proposal that could not be accepted is not offered: a `move` that `thread.place` would refuse
// as a cycle or as too deep is refused when proposed. A `move` the copy from tracks carried
// (`args.carried`, which only schema.ts writes) was offered under the rules before, where a track
// took any thread: accepting it places the thread whatever the depth, as the copy kept every chain
// that was deeper than the cap.

import { parse } from "../parse-json.js";
import { isConversation, threadOfTrack, topOf } from "../records.js";
import type { Tx } from "../tx.js";
import { plainLine } from "../../../text/plain-line.js";
import { placeRefusal } from "../placement.js";
import { isOwnSession, reach } from "../who-may.js";
import type { Principal } from "../../../auth/principal.js";
import { isId } from "../../../ids/session-ids.js";
import { byFor, isSid, isStr, isTid } from "./args.js";
import { targetThread } from "./anchor.js";
import { openProposal, ownsTarget, spansOnAccept } from "./doc.js";
import { openFinish } from "./done.js";
import { runMutation } from "./run.js";
import { applied, refuse, refuseKeeping, type MutationFn, type MutationRefusal } from "./outcome.js";
import type { MutationName } from "./table.js";

type ProposalRec = { id: string; kind: string; target: string; by: string; what: string | null; args: string | null; state: string; audience: string };
/** The one check of a proposal's id: the one the routes that accept and dismiss it make (http/api/route-table.ts). */
const isPid = (v: unknown): v is string => isId("prp", v);

/** The most of an agent's own words that stand beside a choice of the owner's, as an ask's reason. */
const SAID_MAX = 200;

const proposalCreate: MutationFn = (tx, p, args) => {
  const { proposalId, kind, target, what } = args;
  let a = (args.args ?? {}) as Record<string, unknown>;
  if (typeof a === "object" && a !== null && "carried" in a) return refuse("invalid_request", "args");
  if (!isPid(proposalId)) return refuse("invalid_request", "proposalId");
  if (!isStr(what, 500)) return refuse("invalid_request", "what");
  if (typeof target !== "string" || !/^(cs|trk)_[0-9A-Za-z]{4,40}$/.test(target)) return refuse("invalid_request", "target");
  if (typeof a !== "object" || a === null || Array.isArray(a)) return refuse("invalid_request", "args");
  if (kind === "wrap") return refuse("refused", "Tracks are gone. To gather threads, move them under a thread: propose a `move` with `args: { parent }`.");
  if (kind === "move" && a.parent === undefined && isTid(a.trackId)) {
    const became = threadOfTrack(tx.sql, a.trackId);
    if (!became) return refuse("not_found");
    a = { parent: became.id };
  }
  const shape =
    (kind === "done" && (a.outcome === undefined || isStr(a.outcome, 500))) ||
    (kind === "move" && (a.parent === null || isSid(a.parent))) ||
    (kind === "edit" && Number.isInteger(a.baseRev) && typeof a.text === "string");
  if (!shape) return refuse("invalid_request", "kind");
  const named = targetThread(tx, target);
  if (!named || !(p.kind === "platform" || reach(tx.sql, p, named) === "act")) return refuse("not_found");
  // The Doc of a thread is the one of the top-level thread above it, where `doc.save` writes: a change to it is offered
  // there. So one from a conversation or a work thread of a bot is offered on the bot, to its owner (design 031 2, G8).
  const s = kind === "edit" ? topOf(tx.sql, named) : named;
  // It ends with its bot (design 028 3.4), so nothing is ever offered in a conversation: a `move` is refused below.
  if (kind === "done" && isConversation(tx.sql, s)) return refuse("refused", "is_conversation");
  // A bot does not finish: its person says when it is done (design 028 5.7).
  if (kind === "done" && s.bot === 1 && isOwnSession(p, s.id)) return refuse("refused", "is_bot");
  if (tx.sql.exec("SELECT 1 FROM proposal WHERE id = ?", proposalId).length > 0) return refuse("taken");
  // It said itself that it finished, which offers its Done already: another's words do not take the place of its own.
  if (kind === "done" && !isOwnSession(p, s.id) && openFinish(tx.sql, s.id) !== null) return applied();
  if (kind === "move") {
    const no = placeRefusal(tx.sql, s.id, a.parent as string | null);
    if (no) return refuse("refused", no);
  }
  const by = byFor(p, args);
  if (kind === "edit") {
    // Says itself what it is, whatever its author calls it: a yes writes the Doc.
    const said = plainLine(what, SAID_MAX);
    const { baseRev, text } = a;
    openProposal(tx, { id: proposalId, kind, target: s.id, by, what: s.bot === 1 ? "Change this bot's instructions" : "Change this thread's Doc", args: { baseRev, text, ...(said ? { said } : {}) } });
    return applied();
  }
  // A published bot hears others than its owner, who presses the button beneath these words.
  const words = s.subject === null ? what : plainLine(what, SAID_MAX) || (kind === "done" ? "Mark this thread done" : "Move this thread");
  openProposal(tx, { id: proposalId, kind: kind as string, target: s.id, by, what: words, args: a });
  return applied();
};

const isRefusal = (v: unknown): v is MutationRefusal => typeof v === "object" && v !== null && (v as { ok?: unknown }).ok === false;

function openOf(tx: Tx, p: Principal, id: unknown): ProposalRec | MutationRefusal {
  if (!isPid(id)) return refuse("invalid_request", "proposalId");
  const r = tx.sql.exec<ProposalRec>("SELECT * FROM proposal WHERE id = ?", id)[0];
  if (!r || !ownsTarget(tx, p, r.target)) return refuse("not_found");
  if (r.state !== "open") return refuse("refused", "not_open");
  return r;
}

const settle = (tx: Tx, id: string, state: string) => {
  tx.sql.exec("UPDATE proposal SET state = ? WHERE id = ?", state, id);
  tx.stamp("proposal", id);
};

const proposalAccept: MutationFn = (tx, p, args, edge) => {
  const r = openOf(tx, p, args.proposalId);
  if (isRefusal(r)) return r;
  const a = parse<Record<string, unknown>>(r.args, {});
  if (r.kind === "wrap") return refuseKeeping("refused", "Tracks are gone; this proposal is void.", {}, (k) => settle(k, r.id, "void"));
  const target = targetThread(tx, r.target);
  const sid = target?.id ?? r.target;
  const [name, margs]: [string, Record<string, unknown>] =
    r.kind === "done"
      ? ["thread.done", { sid, outcome: a.outcome }]
      : r.kind === "move"
        ? ["thread.place", "parent" in a ? { sid, parent: a.parent } : { sid, trackId: a.trackId }]
        : ["doc.save", { sid, baseRev: a.baseRev, text: a.text, spans: target ? spansOnAccept(tx.sql, target, a.text as string, r.by) : [] }];
  const out = runMutation(tx, p, name, margs, r.kind === "move" && a.carried === true ? { ...edge, carried: true } : edge);
  if (!out.ok) {
    if (r.kind === "edit" && out.code === "conflict") {
      const { ok: _ok, code, reason, ...more } = out;
      return refuseKeeping(code, reason, more, (k) => settle(k, r.id, "void"));
    }
    return out;
  }
  if (tx.sql.exec("SELECT 1 FROM proposal WHERE id = ?", r.id).length > 0) settle(tx, r.id, "accepted");
  return out;
};

const proposalDismiss: MutationFn = (tx, p, args) => {
  const r = openOf(tx, p, args.proposalId);
  if (isRefusal(r)) return r;
  settle(tx, r.id, "dismissed");
  return applied();
};

export const PROPOSAL_MUTATIONS = {
  "proposal.create": proposalCreate,
  "proposal.accept": proposalAccept,
  "proposal.dismiss": proposalDismiss,
} satisfies Partial<Record<MutationName, MutationFn>>;
