// The ComputerDurableObject namespace as the edge routes reach it: an organization's object by name, and
// the names that are not an organization's.

import type { ComputerEdgeEnv } from "../actors/computer/config.js";
import type { ComputerDurableObject } from "../actors/computer/durable-object.js";
import { CONNECT_CODE_INDEX_PREFIX } from "../actors/connect-codes/codes.js";
import { besideHosts } from "../deployment-region.js";
import { POOL_OBJECT } from "../ids/computer-names.js";

export type ComputerStub = DurableObjectStub<ComputerDurableObject>;
type MoveStatus = Awaited<ReturnType<ComputerDurableObject["moveStatus"]>>;

/**
 * A ComputerDurableObject by name, an organization's or a reserved one, made beside the hosts (deployment-region.ts `besideHosts`).
 * It follows an object that moved under another name; `exactly` is for the move itself, which means the object of this name.
 */
export function computerOf(env: ComputerEdgeEnv, name: string, exactly = false): ComputerStub {
  return besideHosts(env.COMPUTERS as unknown as DurableObjectNamespace<ComputerDurableObject>, name, env, exactly);
}

/** The name an organization's Computer is moved under (design 029): beside the hosts, the organization id unchanged inside it. */
export const movedName = (organizationId: string): string => `machine:${organizationId}`;

/**
 * Where an organization stands in a move, read from both names. A Durable Object is made by its first call,
 * so the new name is asked only when the old one says a move was asked for; until then it is "absent" and stays so.
 */
export async function moveStatusOf(env: ComputerEdgeEnv, organizationId: string): Promise<{ old: MoveStatus; new: MoveStatus | "absent" }> {
  // Either end aborts its instance as a step of the move ends, which fails a read that lands on it: read again on fresh stubs.
  for (let tries = 1; ; tries++) {
    try {
      const old = await computerOf(env, organizationId, true).moveStatus();
      return { old, new: old.asked || old.movedTo ? await computerOf(env, movedName(organizationId), true).moveStatus() : "absent" };
    } catch (error) {
      if (tries >= 3) throw error;
    }
  }
}

/**
 * One step of an organization's move, asked of the new object: the move itself (`force`: also while a turn
 * runs), a move taken back before it went live, or the frozen old copy emptied. Either end aborts its
 * instance once its state is stored, which fails the call that asked: asked again on a fresh stub, it
 * answers what happened. A refusal is thrown as it is, its message starting `move: `.
 */
export async function moveOrganization(env: ComputerEdgeEnv, organizationId: string, step: "move" | "back" | "empty" = "move", force = false): Promise<void> {
  const to = movedName(organizationId);
  if (step === "move") await computerOf(env, organizationId, true).moveAsked(to);
  for (let tries = 1; ; tries++) {
    try {
      if (step === "empty") await computerOf(env, to, true).moveForgetOld();
      else if (step === "back") await computerOf(env, to, true).moveBack();
      else await computerOf(env, to, true).moveArrive(organizationId, force, tries > 1);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A take-back's own abort fails the call that asked with its reason: asked again, it answers that it is done.
      const own = step === "back" && message.includes("move: taken back") && tries < 3;
      if (message.includes("move: ") && !own) throw new Error(message.slice(message.indexOf("move: ")));
      if (tries >= 3) throw error;
    }
  }
}

/** Names of ComputerDurableObjects that are not an organization's: the pool's slot table, a moved organization's object, Slack team links and connect code routing. */
export function reservedName(name: string): boolean {
  return name === POOL_OBJECT || name.startsWith("machine:") || name.startsWith("computer-slack-team:") || name.startsWith(CONNECT_CODE_INDEX_PREFIX);
}
