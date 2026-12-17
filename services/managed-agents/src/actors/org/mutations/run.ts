// Org's mutations (spec 19.2, 39): one function per name, in `MUTATIONS`.
//
// The shape: `(tx, p, args, edge) => MutationOutcome`.
// - `tx` is the transaction (`../tx.ts`): read through `tx.sql` and the readers (`../records.ts`), write and
//   then `tx.stamp(table, ...key)`, `tx.remove`, `tx.op` (the undo row, when section 39 gives an
//   inverse), `tx.occur` / `tx.occurFor`, and the owed calls (`tx.sendAccess`, `tx.interrupt`, …).
// - `p` is the caller. The function's first act is its authorization (19.2's table): a row the
//   caller cannot see, or may not change, is `refuse("not_found")`; a rule's no is
//   `refuse("refused", reason)`; arguments of the wrong shape are `refuse("invalid_request", why)`.
// - `args` is the request's body plus the ids of its path (`sid`, `tid`, …), unchecked.
// - `edge` is what the edge established and a body cannot claim (`EdgeFacts`): the caller's name and
//   email, and what GitHub did for `result.merge` and `result.revert`.
// - It answers `applied(value?)` or a refusal. `runMutation` undoes whatever a refused function
//   wrote, so a mutation may call another through `runMutation` and pass its refusal on.
// The envelope (the `Idempotency-Key`, the publish) is `Org.mutate`'s, not a mutation's.
// - What an accepted mutation tells analytics is a `MutationReport` beside it (`THREAD_REPORTS`),
//   read by name through `reportOf`: the envelope names no mutation.
//
// Files: thread.ts, track.ts (40.7), doc.ts (doc.save, read.set, pref.set), result.ts, proposal.ts,
// undo.ts; and of areas and work (design 025, section 8.4): areas.ts, work-items.ts, asks.ts,
// sessions-area.ts, notes.ts (notes.save, seen.set), with area-effects.ts what they share and
// registry.ts how one runs another by name; table.ts the names, routes and argument shapes clients send by; outcome.ts the shapes.
// Shared by them: args.ts (argument checks, `byFor`), changes.ts (`Changes`, which writes field
// changes with their effects and makes every op's `fields` and `inverse`; undo.ts replays them),
// done.ts, places.ts, anchor.ts, remove-session.ts, track-agent.ts.

import type { Principal } from "../../../auth/principal.js";
import type { EdgeFacts } from "../contract.js";
import type { Tx } from "../tx.js";
import type { ShareFact } from "../session-analytics.js";
import { keeps, refuse, type MutationFn, type MutationOutcome, type MutationReport } from "./outcome.js";
import { THREAD_MUTATIONS, THREAD_REPORTS } from "./thread.js";
import { TRACK_MUTATIONS } from "./track.js";
import { DOC_MUTATIONS } from "./doc.js";
import { RESULT_MUTATIONS } from "./result.js";
import { PROPOSAL_MUTATIONS } from "./proposal.js";
import { UNDO_MUTATIONS } from "./undo.js";
import { AREA_MUTATIONS } from "./areas.js";
import { WORK_MUTATIONS } from "./work-items.js";
import { ASK_MUTATIONS } from "./asks.js";
import { SESSION_MUTATIONS } from "./sessions-area.js";
import { NOTES_MUTATIONS } from "./notes.js";
import { register } from "./registry.js";
import { canonicalArgs, type MutationName } from "./table.js";

export { applied, refuse, refuseKeeping, type MutationFn, type MutationOutcome, type MutationRefusal } from "./outcome.js";

/** One per name in the table (table.ts). */
export const MUTATIONS: Record<MutationName, MutationFn> = {
  ...THREAD_MUTATIONS,
  ...TRACK_MUTATIONS,
  ...DOC_MUTATIONS,
  ...RESULT_MUTATIONS,
  ...PROPOSAL_MUTATIONS,
  ...UNDO_MUTATIONS,
  ...AREA_MUTATIONS,
  ...WORK_MUTATIONS,
  ...ASK_MUTATIONS,
  ...SESSION_MUTATIONS,
  ...NOTES_MUTATIONS,
};

/** What a mutation reports to analytics when it is accepted; most report nothing. */
const REPORTS: Partial<Record<MutationName, MutationReport>> = {
  ...THREAD_REPORTS,
};

/** What the accepted mutation `name`, sent `args` by `p`, tells analytics (`Org.mutate` sends it); null for nothing. */
export function reportOf(p: Principal, name: string, args: unknown): ShareFact | null {
  const report = Object.hasOwn(REPORTS, name) ? REPORTS[name as MutationName] : undefined;
  if (!report) return null;
  return report(p, typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {});
}

/** Run one mutation by name. A refusal leaves no write behind. */
export function runMutation(tx: Tx, p: Principal, name: string, args: unknown, edge: EdgeFacts = {}): MutationOutcome {
  const fn = Object.hasOwn(MUTATIONS, name) ? MUTATIONS[name as MutationName] : undefined;
  if (!fn) return refuse("invalid_request", "unknown_mutation");
  const input = canonicalArgs(name, typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {});
  // The turn the call was made in (025, section 8.8), for the ops it writes; a mutation run by another keeps the first's.
  const was = tx.cause;
  if (edge.cause !== undefined && tx.cause === null) tx.cause = edge.cause;
  let out: MutationOutcome;
  try {
    out = tx.attempt(() => fn(tx, p, input, edge));
  } finally {
    tx.cause = was;
  }
  const keep = out.ok ? undefined : keeps.get(out);
  if (keep) {
    keeps.delete(out as never);
    tx.attempt(() => {
      keep(tx);
      return { ok: true };
    });
  }
  return out;
}

register(runMutation, MUTATIONS);
