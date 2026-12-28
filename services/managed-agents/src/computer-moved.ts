// A Computer that moved under another name, as its callers meet it (the move itself: actors/computer/move.ts;
// design 029, "Moving existing session objects beside the hosts"). The old object refuses every call with
// `moved` and the name it went to; the new one refuses with `arriving` until it is live.
// The rule first: an organization's Computer is asked under the rule's name, `machine:<org>`, and that
// object points back at the old name for an organization not moved yet.

import { ruleName } from "./ids/computer-names.js";

/** What a refused call throws; a resolver reads the prefix and follows the name after it. */
export const MOVED = "computer_moved:";
export const ARRIVING = "computer_arriving";

/** The name a refusal points at; null when the error is not `moved`. Reads through the RPC layer's own prefixes. */
export function movedTo(error: unknown): string | null {
  const text = error instanceof Error ? error.message : String(error);
  const at = text.indexOf(MOVED);
  return at < 0 ? null : text.slice(at + MOVED.length).trim() || null;
}
/** Arriving, or the abort that ends an arrival reaching a call that was waiting at the door: nothing ran, so the call is made again. */
export const isArriving = (error: unknown): boolean => /computer_arriving|computer arrived|move: taken back/.test(error instanceof Error ? error.message : String(error));

// What this isolate has learnt: an organization not yet moved, which still answers under its old name.
const moved = new Map<string, string>();
const ARRIVING_WAIT_MS = 8_000;
const ARRIVING_RETRY_MS = 150;
const HOPS = 3;

/**
 * A Computer stub that follows a move: a call refused with `moved` is made again on the object named,
 * and one refused with `arriving` waits for it to go live, so a caller sees a late answer and never
 * the refusal. Every call returns a plain promise.
 */
export function following<S>(at: (name: string) => S, name: string): S {
  const call = async (method: string, args: unknown[]): Promise<unknown> => {
    const first = ruleName(name) ?? name;
    let target = moved.get(name) ?? first;
    const until = Date.now() + ARRIVING_WAIT_MS;
    for (let hops = 0; ; ) {
      let refusal: unknown;
      try {
        const result = await (at(target) as Record<string, (...args: unknown[]) => unknown>)[method]!(...args);
        if (!(method === "fetch" && result instanceof Response && result.status === 409)) return result;
        refusal = await result.clone().text();
        if (!movedTo(refusal) && !isArriving(refusal)) return result;
      } catch (error) {
        refusal = error;
      }
      const to = movedTo(refusal);
      if (to && hops++ < HOPS) {
        if (to === first) moved.delete(name);
        else {
          if (moved.size > 10_000) moved.clear();
          moved.set(name, to);
        }
        target = to;
      } else if (isArriving(refusal) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, ARRIVING_RETRY_MS));
      // The host's dial is answered, not thrown at: its route would turn a throw into a 500.
      else if (method === "fetch" && isArriving(refusal)) return new Response(ARRIVING, { status: 503, headers: { "retry-after": "1" } });
      else throw refusal instanceof Error ? refusal : new Error(String(refusal));
    }
  };
  return new Proxy(at(ruleName(name) ?? name) as object, {
    get: (stub, property) => (typeof property !== "string" || property === "then" ? Reflect.get(stub, property) : (...args: unknown[]) => call(property, args)),
  }) as S;
}
