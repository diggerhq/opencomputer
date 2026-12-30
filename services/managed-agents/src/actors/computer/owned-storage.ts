// One path to the Computer's storage (design 029, the move). Every statement, transaction and
// alarm call of the object goes through `owned(ctx)`, and each is checked against the owner
// generation its work was admitted under. The generation is captured when a call enters the
// object (`admitting`) and travels with everything that call awaits, so work that was let in
// under one owner cannot write after ownership has changed, however long it waited outside.
//
// Nothing changes the generation yet: it is 0 for the life of an instance and the check always
// passes. What this file gives today is the single path, and a count of storage calls that reach
// it with no admission at all (a timer or listener the capture did not follow), which is what the
// move has to know before it relies on the check.

import { AsyncLocalStorage } from "node:async_hooks";

/** Storage was called by work admitted under an owner generation that is no longer the current one. */
export class OwnerChanged extends Error {
  constructor(readonly admitted: number, readonly current: number) {
    super(`this work was admitted under owner generation ${admitted}; the generation is now ${current}`);
    this.name = "OwnerChanged";
  }
}

/** One object's owner generation, and what it has seen of calls that came without one. */
export class Ownership {
  /** The current owner generation. In memory, and nothing moves it yet. */
  generation = 0;
  /** True while the constructor runs: its migrations and reads are the object's own, under the current generation. */
  building = true;
  /** Storage calls after construction that carried no admission. */
  unadmitted = 0;
  /** Called on the first such call of an instance, with what was called and from where; the Computer logs it. */
  onUnadmitted?: (call: string, from: string) => void;

  /** Throws `OwnerChanged` when the calling work was admitted under another generation. */
  check(call: string): void {
    const held = admission.getStore();
    if (held?.owner === this) {
      if (held.generation !== this.generation) throw new OwnerChanged(held.generation, this.generation);
      return;
    }
    if (this.building) return;
    this.unadmitted += 1;
    if (Ownership.strict) throw new Error(`storage ${call} outside any admitted call of the Computer`);
    if (this.unadmitted === 1) this.onUnadmitted?.(call, caller());
  }

  /** Tests set this: a storage call with no admission throws instead of being counted. */
  static strict = false;
}

/** The first frames of the stack outside this file: where an unadmitted call came from. */
function caller(): string {
  const frames = (new Error().stack ?? "").split("\n").slice(1).map((frame) => frame.trim());
  return frames.filter((frame) => !frame.includes("owned-storage")).slice(0, 3).join(" < ");
}

type Admission = { owner: Ownership; generation: number };
const admission = new AsyncLocalStorage<Admission>();
const ownerships = new WeakMap<object, Ownership>();

/** The ownership of a state that `owned` made; undefined for any other. */
export function ownershipOf(ctx: DurableObjectState): Ownership | undefined {
  return ownerships.get(ctx);
}

/** Run `fn` as work admitted under the owner's current generation, unless it already runs inside such work. */
export function admit<T>(owner: Ownership, fn: () => T): T {
  if (admission.getStore()?.owner === owner) return fn();
  return admission.run({ owner, generation: owner.generation }, fn);
}

/** A view of `target` whose members named in `over` are replaced; every other member is the target's own, bound to it. */
function view<T extends object>(target: T, over: Record<string | symbol, unknown>): T {
  const bound = new Map<string | symbol, unknown>();
  return new Proxy(target, {
    get(_, key) {
      if (key in over) return over[key];
      if (bound.has(key)) return bound.get(key);
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const fn = (value as (...args: unknown[]) => unknown).bind(target);
      bound.set(key, fn);
      return fn;
    },
  });
}

/**
 * The state the Computer is built on: the same object, with storage that checks the owner
 * generation on every statement, transaction, key write and alarm call. The class never holds
 * the raw state, so there is no second path.
 */
export function owned(raw: DurableObjectState, onUnadmitted?: (call: string, from: string) => void): DurableObjectState {
  const owner = new Ownership();
  owner.onUnadmitted = onUnadmitted;
  const storage = raw.storage;
  const checked = <A extends unknown[], R>(call: string, fn: (...args: A) => R) => (...args: A): R => {
    owner.check(call);
    return fn(...args);
  };
  const sql = view(storage.sql, {
    exec: checked("sql.exec", (query: string, ...bindings: unknown[]) => storage.sql.exec(query, ...(bindings as never[]))),
  });
  const over: Record<string, unknown> = { sql };
  for (const name of ["transactionSync", "transaction", "setAlarm", "deleteAlarm", "put", "delete", "deleteAll", "sync"] as const) {
    const fn = (storage[name] as (...args: unknown[]) => unknown).bind(storage);
    over[name] = checked(name, fn);
  }
  const ctx = view(raw, { storage: view(storage, over) });
  ownerships.set(ctx, owner);
  // The constructor is synchronous: by the next microtask it has returned, and a call with no
  // admission from then on is counted.
  queueMicrotask(() => void (owner.building = false));
  return ctx;
}

/**
 * Make every method of the class admit its work: a call from outside (RPC, fetch, the alarm, a
 * socket event) captures the generation; a call from inside one keeps the generation it has.
 * The prototype is patched once, so the methods stay where RPC looks for them.
 */
export function admitting(cls: { prototype: object }): void {
  type T = { ctx: DurableObjectState };
  const proto = cls.prototype as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor") continue;
    const described = Object.getOwnPropertyDescriptor(proto, name)!;
    if (typeof described.value !== "function") continue;
    const method = described.value as (this: T, ...args: unknown[]) => unknown;
    const wrapped = function (this: T, ...args: unknown[]): unknown {
      const owner = ownerships.get(this.ctx);
      if (!owner || admission.getStore()?.owner === owner) return method.apply(this, args);
      return admit(owner, () => method.apply(this, args));
    };
    Object.defineProperty(wrapped, "name", { value: name });
    Object.defineProperty(proto, name, { ...described, value: wrapped });
  }
}
