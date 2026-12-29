/**
 * What a computer call may use (work 080): only the
 * connections people granted to the organization's computer, never anyone's
 * personal connections. A grant is for one thread (the session the key was
 * minted for), for the person who owns that thread, or for everyone; the
 * narrowest that has a match wins, as for secrets. A scheduled run's thread
 * also reaches what was granted for the thread its schedule is on (design 027
 * 5.6), after its own and before its owner's.
 *
 * Beneath a published bot only what was granted to the bot counts (design 031
 * 3.2). A session that is not live reaches nothing.
 *
 * A thread's grant names it by its runner key, or by its `cs_` id (design 029
 * 4.2: read both before any writer says the id). Both are the same thread.
 */

import type { ComputerServiceAttachment, Connection } from "../protocol.js";
import type { RequestIdentity } from "./auth.js";
import type { AccountDurableObject } from "./account-do.js";
import type { ComputerDurableObject } from "../actors/computer/durable-object.js";
import { besideHosts } from "../deployment-region.js";

/**
 * Whom a computer key acts for: its live session and that session's owner, as the gateway has them.
 * `ownerIds`: the same person's other identities (their Slack user and their dashboard user, once
 * `!link`ed), so a grant for all their threads made in Slack or in the app reaches both.
 */
export interface ComputerGrantAudience {
  sessionKey: string;
  /** The same session's `cs_` id. */
  sessionId?: string;
  /** For a scheduled run's thread: the runner key of the thread its schedule is on, live or not. */
  scheduleKey?: string;
  /** The same schedule's thread, by its `cs_` id. */
  scheduleId?: string;
  /** Absent when no identity of the owner is known: such a session reaches no grant for a person. */
  ownerId?: string;
  ownerIds?: string[];
  /** The published bot the session acts as: its grants are then the only ones that count. */
  bot?: string;
}

interface Env {
  ACCOUNTS: DurableObjectNamespace<AccountDurableObject>;
  COMPUTERS?: unknown;
  AZURE_COMPUTER_REGION?: string;
}

/**
 * One thread's grants, whichever way each names it. A label it has under both names is one grant when they agree;
 * when they name different connections neither is used, and no wider grant takes its place: which one the person
 * meant is not known.
 */
function agreed(grants: ComputerServiceAttachment[], sessionId?: string): ComputerServiceAttachment[] {
  const byLabel = new Map<string, ComputerServiceAttachment | null>();
  for (const grant of grants) {
    const label = `${grant.service}\n${grant.label}`;
    const have = byLabel.get(label);
    if (have === undefined) byLabel.set(label, grant);
    else if (have && have.connectionId !== grant.connectionId) {
      byLabel.set(label, null);
      console.warn(JSON.stringify({ level: "warn", event: "computer.grant_conflict", service: grant.service, sessionId }));
    }
  }
  return [...byLabel.values()].filter((grant): grant is ComputerServiceAttachment => grant !== null);
}

/** Whether a grant is for an audience, from the narrowest way it can be to the widest. */
function tiersOf(audience: ComputerGrantAudience): Array<(a: ComputerServiceAttachment) => boolean> {
  if (audience.bot) return [(a) => a.scope === "bot" && a.subject === audience.bot];
  const thread = (key?: string, id?: string) => (a: ComputerServiceAttachment) =>
    a.scope === "session" && a.subject !== "" && (a.subject === key || a.subject === id);
  return [
    thread(audience.sessionKey, audience.sessionId),
    thread(audience.scheduleKey, audience.scheduleId),
    (a) => a.scope === "user" && (a.subject === audience.ownerId || !!audience.ownerIds?.includes(a.subject)),
    (a) => a.scope === "everyone",
  ];
}

/** Every grant that is for an audience, whichever of them counts. */
export const attachmentsInReach = (attachments: ComputerServiceAttachment[], audience: ComputerGrantAudience): ComputerServiceAttachment[] =>
  attachments.filter((attachment) => tiersOf(audience).some((inTier) => inTier(attachment)));

/** The granted connections for a service, from the narrowest audience that has any (optionally only one label). */
export function narrowestGrantedConnections(
  attachments: ComputerServiceAttachment[],
  audience: ComputerGrantAudience | null,
  label?: string,
): Connection[] {
  if (!audience) return [];
  const candidates = label ? attachments.filter((a) => a.label === label) : attachments;
  for (const inTier of tiersOf(audience)) {
    const matched = candidates.filter(inTier);
    if (matched.length > 0) return (matched[0]!.scope === "session" ? agreed(matched, audience.sessionId) : matched).map((a) => a.connection);
  }
  return [];
}

/**
 * Every granted connection the audience can reach, across services: for each
 * service and label, the narrowest audience's grants, as a call naming that
 * label would resolve them.
 */
export function reachableGrantedConnections(
  attachments: ComputerServiceAttachment[],
  audience: ComputerGrantAudience | null,
): Connection[] {
  const reachable = new Map<string, Connection>();
  const seen = new Set<string>();
  for (const { service, label } of attachments) {
    const key = `${service}\n${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ofService = attachments.filter((a) => a.service === service);
    for (const connection of narrowestGrantedConnections(ofService, audience, label)) {
      reachable.set(connection.id, connection);
    }
  }
  return [...reachable.values()];
}

const askComputer = async (env: Env, org: string, sessionKey: string): Promise<ComputerGrantAudience | null> =>
  besideHosts(env.COMPUTERS as DurableObjectNamespace<ComputerDurableObject>, org, env).grantAudience(sessionKey);

/** Asks the Computer for `grantAudience` now, before the door has answered. It decides nothing: `grantAudience` reads it only once a subject is known. */
export function aheadOfDoor(env: Env, identity: RequestIdentity): void {
  if (!identity.sessionKey || !env.COMPUTERS) return;
  identity.audienceAhead = askComputer(env, identity.accountId, identity.sessionKey);
  // A request the door refuses never reads it; one that does still gets the failure.
  identity.audienceAhead.catch(() => undefined);
}

/**
 * The live session a computer key acts for, its owner, and the published bot it
 * acts as. Null, which reaches nothing: a key without one, one whose thread has
 * ended, and one whose subject the door (edge/index.ts) did not look up.
 */
export async function grantAudience(env: Env, identity: RequestIdentity): Promise<ComputerGrantAudience | null> {
  const subject = identity.subject;
  if (!identity.sessionKey || !env.COMPUTERS || !subject || subject.kind === "none") return null;
  const audience = await (identity.audienceAhead ?? askComputer(env, identity.accountId, identity.sessionKey));
  return audience && subject.kind === "bot" ? { ...audience, bot: subject.bot } : audience;
}

/** The connections a computer key may use for a service. */
export async function computerGrantedConnections(
  env: Env,
  identity: RequestIdentity,
  service: string,
  label?: string,
): Promise<Connection[]> {
  const audience = await grantAudience(env, identity);
  const attachments = await env.ACCOUNTS.getByName(identity.accountId).listComputerServiceAttachments(service);
  return narrowestGrantedConnections(attachments, audience, label);
}

/** Every connection a computer key may use, for `GET /v1/connections`. */
export async function computerReachableConnections(env: Env, identity: RequestIdentity): Promise<Connection[]> {
  const audience = await grantAudience(env, identity);
  const attachments = await env.ACCOUNTS.getByName(identity.accountId).listComputerServiceAttachments();
  return reachableGrantedConnections(attachments, audience);
}

export const COMPUTER_GRANT_HINT =
  "The computer uses only connections people grant it. Ask the person in the thread to connect one and grant it to the computer.";
