// The move's one way to an object by its id (design 029, condition 5). Everything else reaches an object by name,
// through the resolver. What leaves this file is a port: the move's own calls and nothing more. No stub is handed
// out, so no caller can make an application call, or a fetch, on an object it addressed by id.

import type { Movable } from "./relocate.js";

/** The calls of a move. Closed: a call that is not here cannot be made by id. */
export const MOVE_CALLS = ["relocReserve", "relocPrepare", "relocPull", "relocBatch", "relocCommit", "relocCancel", "relocDecision", "relocRewrite"] as const;
export type MoveCall = (typeof MOVE_CALLS)[number];
export type MovePort = Pick<Movable, MoveCall>;

interface ById {
  idFromString(id: string): DurableObjectId;
  newUniqueId(): DurableObjectId;
  get(id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions): unknown;
}

/** The object `id` of `namespace`, for the move's calls only; `city` places it when it is first made. */
export function movePort(namespace: ById, id: string, city?: string | null): MovePort {
  const call =
    (method: MoveCall) =>
    (...args: unknown[]): unknown => {
      const options = city ? { locationHint: city as DurableObjectLocationHint } : undefined;
      const object = namespace.get(namespace.idFromString(id), options) as Record<MoveCall, (...args: unknown[]) => unknown>;
      return object[method](...args);
    };
  return Object.freeze(Object.fromEntries(MOVE_CALLS.map((method) => [method, call(method)]))) as unknown as MovePort;
}

/**
 * The owner's door, by name: where a move begins. An object is not asked anything by id until its reservation, made
 * through its name, is known to be stored (the coordinator holds its receipt); a target the coordinator picked is the
 * one exception, bound by the reservation it is handed in `relocPrepare`, which carries the name.
 */
export function moveDoor(namespace: { getByName(name: string): unknown }, name: string): Pick<MovePort, "relocReserve" | "relocCancel"> {
  const call =
    (method: "relocReserve" | "relocCancel") =>
    (...args: unknown[]): unknown =>
      (namespace.getByName(name) as Record<string, (...args: unknown[]) => unknown>)[method]!(...args);
  return Object.freeze({ relocReserve: call("relocReserve"), relocCancel: call("relocCancel") }) as unknown as Pick<MovePort, "relocReserve" | "relocCancel">;
}

/** A new object's id: where a copy will be made. Never shown to a caller before the source has committed to it. */
export const pickTarget = (namespace: ById): string => namespace.newUniqueId().toString();
