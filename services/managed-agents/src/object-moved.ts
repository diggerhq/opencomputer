// A Computer or a SessionLog that moved to another object, as its callers meet it (design 029, "The reshaped move").
// The name stays the one address everyone can derive, and the authority. An object that gave its rows away refuses
// every call, before doing anything, with `moved`, the id of the object that has them and that move's generation;
// an object reached by id that was never given anything refuses with `unbound`. Nothing refuses yet: no object moves.

/** `object_moved:<generation>:<id>`: what a moved object throws, and the value of `MOVED_HEADER` on its 409 to a `fetch`. */
export const MOVED = "object_moved:";
/** What an object reached by an id it does not own throws: the caller's hint is wrong, and the name knows. */
export const UNBOUND = "object_unbound";
/** A `fetch` cannot throw at a host's dial, so its 409 carries the refusal here. */
export const MOVED_HEADER = "x-opencomputer-object-moved";

export type Refusal = { kind: "moved"; to: string; generation: number } | { kind: "unbound" };

// Only an error that is the refusal counts, never one that quotes it: an error's text can hold what a person typed.
const REFUSAL = /^(?:Error: )?(?:object_moved:(\d{1,15}):([0-9a-f]{64})|(object_unbound))\s*$/;

/** The refusal an error, or a `MOVED_HEADER` value, is; null for anything else. */
export function refusalOf(error: unknown): Refusal | null {
  const found = REFUSAL.exec(error instanceof Error ? error.message : typeof error === "string" ? error : "");
  if (!found) return null;
  return found[3] ? { kind: "unbound" } : { kind: "moved", to: found[2]!, generation: Number(found[1]) };
}

export const movedRefusal = (to: string, generation: number): string => `${MOVED}${generation}:${to}`;

// What this isolate has learnt: the object a name's rows were last seen at. A hint, lost with the isolate and never
// the truth: a wrong one costs a refused call. It only moves forward, to a higher generation.
const hints = new Map<string, { to: string; generation: number }>();
const HINTS = 10_000;
/** A chain is shortened once a move commits, so a call meets one refusal, or two from a stale hint. More is a fault. */
const HOPS = 4;

/** For tests: what the isolate holds for a name. */
export const hintOf = (kind: string, name: string) => hints.get(`${kind}\n${name}`);
export const forgetHints = () => hints.clear();

/**
 * A stub that follows a move. A call goes to the named object exactly as it always did, or to the object this
 * isolate last saw the name's rows at; one refused with `moved` is made again there. A refusal is given before
 * the object does anything, so the second call is the first to run. A hint that leads nowhere (an object that
 * owns nothing, a pointer that does not go forward) sends the call back to the name once; after that, or past
 * `HOPS`, the refusal is thrown: no owner is guessed. Every call returns a plain promise.
 */
export function following<S>(kind: string, name: string, byName: () => S, byId: (id: string) => S): S {
  const key = `${kind}\n${name}`;
  const call = async (method: string, args: unknown[]): Promise<unknown> => {
    const hint = hints.get(key);
    let at: string | null = hint?.to ?? null;
    let generation = hint?.generation ?? 0;
    let returned = false;
    for (let hops = 0; ; hops++) {
      const target = (at === null ? byName() : byId(at)) as Record<string, (...args: unknown[]) => unknown>;
      let refusal: Refusal | null;
      let refused: unknown;
      try {
        const result = await target[method]!(...args);
        refusal = method === "fetch" && result instanceof Response && result.status === 409 ? refusalOf(result.headers.get(MOVED_HEADER) ?? "") : null;
        if (!refusal) return result;
        refused = result;
      } catch (error) {
        refusal = refusalOf(error);
        if (!refusal) throw error;
        refused = error;
      }
      const giveUp = (): unknown => {
        if (refused instanceof Response) return refused;
        throw refused;
      };
      if (hops >= HOPS) return giveUp();
      if (refusal.kind === "moved" && refusal.generation > generation) {
        generation = refusal.generation;
        at = refusal.to;
        const known = hints.get(key);
        if (!known || known.generation < generation) {
          if (hints.size >= HINTS) hints.clear();
          hints.set(key, { to: at, generation });
        }
      } else if (at !== null && !returned) {
        // The hint is wrong or behind: ask the name, which every move of this object has told.
        if (hints.get(key)?.to === at) hints.delete(key);
        returned = true;
        at = null;
        generation = 0;
      } else return giveUp();
    }
  };
  return new Proxy(byName() as object, {
    get: (stub, property) =>
      typeof property !== "string" || property === "then" || property === "id" || property === "name" ? Reflect.get(stub, property) : (...args: unknown[]) => call(property, args),
  }) as S;
}

/** A namespace as `following` needs it: by name as its callers always reached it, and by the id a refusal gives. */
interface Objects<S> {
  getByName(name: string, options?: DurableObjectNamespaceGetDurableObjectOptions): S;
}
type ById<S> = { idFromString(id: string): DurableObjectId; get(id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions): S };

/** `following` over a namespace binding; `placement` as the caller already gave it to `getByName`. */
export function followingIn<S>(kind: string, namespace: Objects<S>, name: string, placement?: DurableObjectNamespaceGetDurableObjectOptions): S {
  const byId = namespace as unknown as ById<S>;
  return following(
    kind,
    name,
    () => (placement ? namespace.getByName(name, placement) : namespace.getByName(name)),
    (id) => (placement ? byId.get(byId.idFromString(id), placement) : byId.get(byId.idFromString(id))),
  );
}
