// The ComputerDurableObject namespace as the edge routes reach it: an organization's object by name, and
// the names that are not an organization's.

import type { ComputerEdgeEnv } from "../actors/computer/config.js";
import type { ComputerDurableObject } from "../actors/computer/durable-object.js";
import { CONNECT_CODE_INDEX_PREFIX } from "../actors/connect-codes/codes.js";
import { besideHosts } from "../deployment-region.js";
import { POOL_OBJECT } from "../ids/computer-names.js";

export type ComputerStub = DurableObjectStub<ComputerDurableObject>;

/** A ComputerDurableObject by name, an organization's or a reserved one, made beside the hosts (deployment-region.ts `besideHosts`). */
export function computerOf(env: ComputerEdgeEnv, name: string): ComputerStub {
  return besideHosts(env.COMPUTERS as unknown as DurableObjectNamespace<ComputerDurableObject>, name, env);
}

/** Names of ComputerDurableObjects that are not an organization's: the pool's slot table, Slack team links and connect code routing. */
export function reservedName(name: string): boolean {
  return name === POOL_OBJECT || name.startsWith("computer-slack-team:") || name.startsWith(CONNECT_CODE_INDEX_PREFIX);
}
