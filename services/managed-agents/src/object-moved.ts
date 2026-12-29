// A Computer or a SessionLog that moved to another object, as its callers meet it (design 029, "The reshaped move").
// The name stays the one address everyone can derive, and the authority. An object that gave its rows away refuses
// every call, before doing anything, with `moved`, the id of the object that has them and that move's generation;
// a cancelled target that retains its binding refuses with `unbound`. Nothing refuses yet: no object moves.

export const MOVED = "object_moved:";
export const UNBOUND = "object_unbound";
export const MOVED_HEADER = "x-opencomputer-object-moved";
export const OWNER_HEADER = "x-opencomputer-object-name";

type Kind = "computer" | "log";
export type Refusal = { kind: "moved"; to: string; generation: number } | { kind: "unbound" };
export const movedRefusal = (to: string, generation: number): string => `${MOVED}${generation}:${to}`;

// Reserved top-level RPC result, returned by the owner's door before execution.
// Never infer permission to repeat a call from a thrown error or a string result.
// Bind the result to the requested logical object, including across nested RPCs.
export function refused(kind: Kind, name: string, code: string) {
  return { objectRefusal: code, owner: `${kind}:${name}` };
}

export function refusalOf(code: string): Refusal | null {
  if (code === UNBOUND) return { kind: "unbound" };
  const match = /^object_moved:([1-9]\d{0,14}):([0-9a-f]{64})$/.exec(code);
  return match ? { kind: "moved", to: match[2]!, generation: Number(match[1]) } : null;
}

function decision(method: string, result: unknown, owner: string): Refusal | null {
  if (method === "fetch") {
    if (!(result instanceof Response) || result.status !== 409 || result.headers.get(OWNER_HEADER) !== owner) return null;
    return refusalOf(result.headers.get(MOVED_HEADER) ?? "");
  }
  if (!result || typeof result !== "object" || !Object.hasOwn(result, "objectRefusal")) return null;
  const reply = result as ReturnType<typeof refused>;
  const refusal = typeof reply.objectRefusal === "string" && refusalOf(reply.objectRefusal);
  if (!refusal || reply.owner !== owner || Object.keys(reply).length !== 2) throw new Error("invalid object refusal");
  return refusal;
}

// What this isolate has learnt: the object a name's rows were last seen at. A hint, lost with the isolate and never
// the truth: a wrong one costs a refused call. It only moves forward, to a higher generation.
const hints = new Map<string, { to: string; generation: number }>();
const HINTS = 10_000;
/** A chain is shortened once a move commits, so a call meets one refusal, or two from a stale hint. More is a fault. */
const HOPS = 4;

class ObjectMoveInvariantError extends Error {
  override name = "ObjectMoveInvariantError";
}

/** For tests: what the isolate holds for a name. */
export const hintOf = (kind: string, name: string) => hints.get(`${kind}\n${name}`);
export const forgetHints = () => hints.clear();

/**
 * A stub that follows a move. A call goes to the named object exactly as it always did, or to the object this
 * isolate last saw the name's rows at; one refused with `moved` is made again there. A refusal is given before
 * the object does anything, so the second call is the first to run. A hint that leads nowhere (an object that
 * owns nothing, a pointer that does not go forward) sends the call back to the name once; exceeding
 * `HOPS` is an invariant violation, including for host upgrades. Every call returns a plain promise.
 */
export function following<S>(kind: Kind, name: string, byName: () => S, byId: (id: string) => S): S {
  const key = `${kind}\n${name}`;
  // Calls made through one stub must keep the ordering of that stub.
  const named = byName();
  const owner = `${kind}:${name}`;
  let picked: { id: string; stub: S } | undefined;
  const target = (id: string | null) => {
    if (id === null) return named;
    if (picked?.id !== id) picked = { id, stub: byId(id) };
    return picked.stub;
  };
  const call = async (method: string, args: unknown[]): Promise<unknown> => {
    const hint = hints.get(key);
    let at = hint?.to ?? null;
    let generation = hint?.generation ?? 0;
    let returned = false;
    let visited: Set<string> | undefined;
    for (let hops = 0; ; hops++) {
      const stub = target(at) as Record<string, (...args: unknown[]) => unknown>;
      const result = await stub[method]!(...args);
      const refusal = decision(method, result, owner);
      if (!refusal) return result;
      const giveUp = (): unknown => {
        if (result instanceof Response) return result;
        throw new Error(refusal.kind === "unbound" ? UNBOUND : movedRefusal(refusal.to, refusal.generation));
      };
      if (hops >= HOPS) throw new ObjectMoveInvariantError(`Object move exceeded ${HOPS} forwards`);
      if (at !== null) (visited ??= new Set()).add(at);
      if (refusal.kind === "moved" && refusal.generation > generation && !visited?.has(refusal.to)) {
        const known = hints.get(key);
        // A concurrent call may have followed a later move while this reply was in flight.
        if (known?.generation === refusal.generation && known.to !== refusal.to) return giveUp();
        const next = known && known.generation > refusal.generation ? known : refusal;
        if (visited?.has(next.to)) return giveUp();
        generation = next.generation;
        at = next.to;
        if (!known || known.generation < generation) {
          if (hints.size >= HINTS) hints.clear();
          hints.set(key, { to: at, generation });
        }
      } else if (at !== null && !returned) {
        // A stale hint may ask the name once. Retain the generation floor.
        const known = hints.get(key);
        if (known?.to === at && known.generation === generation) hints.delete(key);
        returned = true;
        at = null;
      } else return giveUp();
    }
  };
  return new Proxy(named as object, {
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
export function followingIn<S>(kind: Kind, namespace: Objects<S>, name: string, placement?: DurableObjectNamespaceGetDurableObjectOptions): S {
  const byId = namespace as unknown as ById<S>;
  return following(
    kind,
    name,
    () => (placement ? namespace.getByName(name, placement) : namespace.getByName(name)),
    (id) => (placement ? byId.get(byId.idFromString(id), placement) : byId.get(byId.idFromString(id))),
  );
}
