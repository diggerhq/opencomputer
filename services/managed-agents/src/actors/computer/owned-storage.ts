// One path to the Computer's storage (design 029, the move). Every statement, transaction and
// alarm call of the object goes through `owned(ctx)`, and each is checked against the owner
// generation its work was admitted under. The generation is captured when a call enters the
// object (`admitting`) and travels with everything that call awaits, so work that was let in
// under one owner cannot write after ownership has changed, however long it waited outside.
//
// The generation and the owner state are stored (table `owner`, one row; none means this object
// is the owner at generation 0, which is every object until something moves). They are read where
// the state is wrapped, before the constructor's first statement, and changed only by `turn`, in
// one transaction with whatever the change writes. Nothing calls `turn` to leave `owner` yet: this
// is the floor a later mover stands on, and what a rollback to this version still understands.
//
// Also counted: storage calls that reach the path with no admission at all (a timer or listener
// the capture did not follow).

import { AsyncLocalStorage } from "node:async_hooks";

/** Storage was called by work admitted under an owner generation that is no longer the current one. */
export class OwnerChanged extends Error {
  constructor(readonly admitted: number, readonly current: number) {
    super(`this work was admitted under owner generation ${admitted}; the generation is now ${current}`);
    this.name = "OwnerChanged";
  }
}

/** A call entered an object that is not the owner now: it is handing its state over, or has. */
export class NotOwner extends Error {
  constructor(readonly state: OwnerState, readonly target: string | null) {
    super(`this object is ${state}, not the owner`);
    this.name = "NotOwner";
  }
}

/** `owner`: it serves. `handing`: released to a target, undecided until commit or the deadline. `forwarded`: the target owns. */
export type OwnerState = "owner" | "handing" | "forwarded";
/** What a state other than `owner` is stored with: the attempt it belongs to, when `handing` ends undecided, and the target. */
export type Handoff = { attempt: string; deadline?: number; target?: string };
type OwnerRow = { state: OwnerState; generation: number; attempt: string | null; deadline: number | null; target: string | null };

const OWNER_TABLE = "CREATE TABLE IF NOT EXISTS owner (one INTEGER PRIMARY KEY CHECK (one = 1), state TEXT NOT NULL, generation INTEGER NOT NULL, attempt TEXT, deadline INTEGER, target TEXT)";

/** One object's owner state and generation, and what it has seen of calls that came without one. */
export class Ownership {
  /** The current owner generation, as stored. */
  generation = 0;
  state: OwnerState = "owner";
  attempt: string | null = null;
  /** When a `handing` object that heard no decision is the owner again (ms). A stored time, so any entry after it resolves it. */
  deadline: number | null = null;
  target: string | null = null;
  now: () => number = Date.now;

  constructor(private readonly storage?: DurableObjectStorage) {
    if (!storage) return;
    storage.sql.exec(OWNER_TABLE);
    const row = [...storage.sql.exec<OwnerRow>("SELECT state, generation, attempt, deadline, target FROM owner WHERE one = 1")][0];
    if (row) Object.assign(this, row);
  }

  /**
   * Store a new owner state, one generation on, in one transaction with what `within` writes.
   * The calling work goes on under the new generation; all other work admitted before it can no
   * longer reach storage. Returns the new generation.
   */
  turn(to: OwnerState, handoff?: Handoff, within?: () => void): number {
    this.check("owner.turn");
    return this.store(to, handoff, within);
  }

  private store(to: OwnerState, handoff?: Handoff, within?: () => void): number {
    if (!this.storage) throw new Error("this ownership has no storage");
    if ((to === "owner") !== !handoff) throw new Error(`owner state ${to} ${handoff ? "takes no" : "needs a"} handoff`);
    if (to === "handing" && handoff?.deadline === undefined) throw new Error("handing needs a deadline");
    const storage = this.storage;
    const next = this.generation + 1;
    storage.transactionSync(() => {
      within?.();
      storage.sql.exec(
        "INSERT INTO owner (one, state, generation, attempt, deadline, target) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (one) DO UPDATE SET state = excluded.state, generation = excluded.generation, attempt = excluded.attempt, deadline = excluded.deadline, target = excluded.target",
        to, next, handoff?.attempt ?? null, handoff?.deadline ?? null, handoff?.target ?? null,
      );
    });
    Object.assign(this, { state: to, generation: next, attempt: handoff?.attempt ?? null, deadline: handoff?.deadline ?? null, target: handoff?.target ?? null });
    const held = admission.getStore();
    if (held?.owner === this) held.generation = next;
    return next;
  }

  /**
   * A call is about to enter. A `handing` object past its deadline is first the owner again (the
   * deadline does not wait for an alarm). Its alarm rows need nothing here: whoever stores
   * `handing` leaves the platform alarm set for the deadline, and that alarm then runs as the
   * owner's and arms the earliest row. Returns whether the call may run: always for the owner;
   * otherwise only a method the handoff itself needs (`open`).
   */
  enter(open: boolean): boolean {
    if (this.state === "handing" && this.deadline !== null && this.now() >= this.deadline) this.store("owner");
    return this.state === "owner" || open;
  }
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
    if (this.state !== "owner") throw new NotOwner(this.state, this.target);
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
  const storage = raw.storage;
  // The stored owner state is read here, before any statement of the constructor; a deadline that passed while no instance ran is resolved now.
  const owner = new Ownership(storage);
  owner.onUnadmitted = onUnadmitted;
  owner.enter(true);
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
 *
 * A call from outside into an object that is not the owner runs only if its method is in `open`
 * (what a handoff itself needs). One in `quiet` returns undefined without running (the alarm: a
 * throw would make the platform retry it, and whoever owns next arms its own); any other throws
 * `NotOwner`.
 */
export function admitting(cls: { prototype: object }, when: { open?: string[]; quiet?: string[] } = {}): void {
  type T = { ctx: DurableObjectState };
  const open = new Set(when.open), quiet = new Set(when.quiet);
  const proto = cls.prototype as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor") continue;
    const described = Object.getOwnPropertyDescriptor(proto, name)!;
    if (typeof described.value !== "function") continue;
    const method = described.value as (this: T, ...args: unknown[]) => unknown;
    const wrapped = function (this: T, ...args: unknown[]): unknown {
      const owner = ownerships.get(this.ctx);
      if (!owner || admission.getStore()?.owner === owner) return method.apply(this, args);
      if (!owner.enter(open.has(name))) {
        if (quiet.has(name)) return undefined;
        throw new NotOwner(owner.state, owner.target);
      }
      return admit(owner, () => method.apply(this, args));
    };
    Object.defineProperty(wrapped, "name", { value: name });
    Object.defineProperty(proto, name, { ...described, value: wrapped });
  }
}
