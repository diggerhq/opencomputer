// How one mutation runs another by name (an ask's `apply`, `session.rename` of a work's session)
// without importing run.ts, which imports every mutation: run.ts registers `runMutation` here.

import type { Principal } from "../../../auth/principal.js";
import type { EdgeFacts } from "../contract.js";
import type { Tx } from "../tx.js";
import type { MutationFn, MutationOutcome } from "./outcome.js";

type Runner = (tx: Tx, p: Principal, name: string, args: unknown, edge?: EdgeFacts) => MutationOutcome;
let runner: Runner | null = null;
let table: Record<string, MutationFn> = {};

export function register(run: Runner, mutations: Record<string, MutationFn>): void {
  runner = run;
  table = mutations;
}

/** `runMutation`, by name. */
export function dispatch(tx: Tx, p: Principal, name: string, args: unknown, edge: EdgeFacts = {}): MutationOutcome {
  if (!runner) throw new Error("mutations are not registered: import mutations/run.js");
  return runner(tx, p, name, args, edge);
}

/** What a mutation would answer, with nothing written: its own checks, run and rolled back. */
export function rehearse(tx: Tx, p: Principal, name: string, args: Record<string, unknown>, edge: EdgeFacts = {}): MutationOutcome {
  const fn = Object.hasOwn(table, name) ? table[name] : undefined;
  if (!fn) return { ok: false, code: "invalid_request", reason: "unknown_mutation" };
  let out: MutationOutcome | undefined;
  tx.attempt(() => {
    out = fn(tx, p, args, edge);
    return { ok: false };
  });
  return out!;
}
