// The ComputerDurableObject namespace as the edge routes reach it: an organization's object by name, and
// the names that are not an organization's.

import type { ComputerEdgeEnv } from "../actors/computer/config.js";
import type { ComputerDurableObject } from "../actors/computer/durable-object.js";
import { CONNECT_CODE_INDEX_PREFIX } from "../actors/connect-codes/codes.js";
import { hostPlacement } from "../deployment-region.js";
import { POOL_OBJECT } from "../ids/computer-names.js";

export type ComputerStub = DurableObjectStub<ComputerDurableObject>;

export function computers(env: ComputerEdgeEnv): DurableObjectNamespace<ComputerDurableObject> {
  return env.COMPUTERS as unknown as DurableObjectNamespace<ComputerDurableObject>;
}

/** An organization's Computer, made beside the hosts when this is the first time it is reached (actors/addresses.ts). */
export function computerOf(env: ComputerEdgeEnv, accountId: string): ComputerStub {
  const placement = hostPlacement(env);
  return placement ? computers(env).getByName(accountId, placement) : computers(env).getByName(accountId);
}


/** Names of ComputerDurableObjects that are not an organization's: the pool's slot table, Slack team links and connect code routing. */
export function reservedName(name: string): boolean {
  return name === POOL_OBJECT || name.startsWith("computer-slack-team:") || name.startsWith(CONNECT_CODE_INDEX_PREFIX);
}
