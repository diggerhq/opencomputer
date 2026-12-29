// Who is asking (spec 34.3), and who may reach a session (spec 36.2). The edge verifies the
// credential and resolves it to a Principal; state and link actors never see a credential.
//
// The edge (cloudflare-workers/api-edge/src/principal.ts) imports the type from here, so this file
// imports nothing but ./scopes.ts.

import type { ApiScope } from "./scopes.js";

/** `created_by` of the one-hour keys a computer session mints (work 080), and the `principal` claim of a call made with one: a reserved id no person has. */
export const COMPUTER_PRINCIPAL = "computer";

export interface Principal {
  org: string;
  /** `usr_…`; `slack:<team>:<user>`; `cs_…` for an agent; `platform`. */
  subject: string;
  kind: "member" | "key" | "agent" | "platform";
  via: "dashboard" | "app" | "opc" | "api" | "slack" | "agent";
  scopes: ApiScope[];
  /** member, key: `['org', 'member:<subject>']`; agent, platform: `[]`. */
  audiences: string[];
  /** agent: the session the key is bound to. */
  session?: string;
  admin: boolean;
  credential: { id: string; expiresAt: number | null };
}

/** The member that every API key with no maker on record counts as: `memberId("")` (ids/session-ids.ts). */
export const NOBODY = "usr_xe3b0c44298fc1c149afbf4c899";
/**
 * An API key that does not say who made it. Every such key is the same member, so it is never the owner of a published
 * bot, nor a person who talks to one (design 031 2): what one of them said or saw, another would.
 */
export const isNobody = (p: Principal): boolean => p.kind === "key" && p.subject === NOBODY;

/** Why a published bot takes no message: still being published, ended, its owner has left the organization, or whose conversation it is may not use it any more. */
export type Closed = "bot_closed" | "bot_ended" | "bot_suspended" | "not_in_audience";
export const CLOSED_WORDS: Record<Closed, string> = {
  bot_closed: "The bot is still being published. If that was refused, publish it again to finish it.",
  bot_ended: "The bot has ended.",
  bot_suspended: "The bot is suspended: its owner has left the organization.",
  not_in_audience: "You can no longer write to this bot. What was said here stays yours to read.",
};

/** A session's access, owned by Org, copied to its SessionLog and its machine. */
export interface Access {
  owner: string;
  /** `org` or `member:<usr_…>`. */
  audience: string;
  writers: "members" | string[];
  /** `by` of agents that may write whatever `writers` says (spec 40.7 step 4): they are also in `writers` when it is a list. */
  agents?: string[];
  /** `by` of agents and people that may read, beyond the audience: a person who may drive it may read it. */
  readers: string[];
  machine: string;
  revision: number;
  /** A bot's own thread (design 028 4.1): it takes no person's turn; they write to their conversation with it. Absent from a log that has not been sent it. */
  bot?: boolean;
  /** It acts as a published bot that takes no message now, and why (design 031 1). */
  closed?: Closed;
  /** It acts as a published bot: its terminal and its files are its owner's alone, whoever else reads it (design 031 2). */
  published?: boolean;
}

/** A stored `via` as the API says it: `dashboard`, what the app was called before, is `app` (design 022 X14). */
export const apiVia = <V extends string>(via: V): V | "app" => (via === "dashboard" ? "app" : via);

/** The `by` of a principal (spec 34.1): `user:<subject>`, `agent:<cs_…>` or `platform`. */
export function byOf(p: Principal): string {
  if (p.kind === "platform") return "platform";
  if (p.kind === "agent") return `agent:${p.session ?? p.subject}`;
  return `user:${p.subject}`;
}

/** The `by` of an event's actor (spec 34.1), or null without one. */
export function byOfActor(actor: { id: string; via: string } | null): string | null {
  if (!actor) return null;
  if (actor.id === "platform" || actor.id === "system" || (actor.via as string) === "platform" || actor.via === "system") return "platform";
  return actor.id.startsWith("cs_") ? `agent:${actor.id}` : `user:${actor.id}`;
}

export function platformPrincipal(org: string): Principal {
  return { org, subject: "platform", kind: "platform", via: "agent", scopes: [], audiences: [], admin: false, credential: { id: "platform", expiresAt: null } };
}

/** Whether `p` may read a session with this access (spec 36.2): anyone else gets `not_found`. */
export function mayRead(p: Principal, access: Access, sessionId: string): boolean {
  if (p.kind === "platform") return true;
  if (p.kind === "agent") return p.session === sessionId || access.readers.includes(byOf(p));
  if (access.published && isNobody(p)) return false;
  return p.audiences.includes(access.audience) || access.readers.includes(byOf(p));
}

/** A member or a member's API key: a person, not an agent or the platform. */
export const isPerson = (p: Principal): boolean => p.kind === "member" || p.kind === "key";

/**
 * Whether a person knows of the session: they read it, or they speak in its Slack thread (the Slack
 * actor admitted them). Anyone else is answered `not_found`, as the session API answers (spec 36.2).
 */
export const knows = (p: Principal, access: Access, sessionId: string) => p.via === "slack" || mayRead(p, access, sessionId);

const STOPS: ReadonlySet<string> = new Set(["interrupt", "cancel", "stop", "suspend"]);

/** Who may put an entry of this kind (an `InboxKind`) in a session's inbox (spec 36.2): SessionLog's rule, and Org's before it owes one. */
export function mayWrite(p: Principal, kind: string, access: Access, sessionId: string): boolean {
  if (access.published && isNobody(p)) return false;
  // Closed to whoever talks to it: they read what was said, and nothing they send does anything (design 031 2).
  if (access.published && access.closed && isPerson(p) && access.owner !== p.subject) return false;
  const by = byOf(p);
  // `agents` (the session that started it, its track's agent) write whatever `writers` says (spec 40.7).
  const listed = (access.writers !== "members" && access.writers.includes(by)) || (p.kind === "agent" && !!access.agents?.includes(by));
  const members = access.writers === "members" && isPerson(p) && knows(p, access, sessionId);
  // The model and its settings: a person who may write, or its owner.
  if (kind === "settings") return isPerson(p) && (members || listed || access.owner === p.subject);
  // Stopping work (an interrupt, a turn's cancel, a subagent's stop, a suspend): any person who may read it; of a published
  // bot, those who write and its owner, who answers for it and may do nothing else in another's conversation (design 031 2).
  if (STOPS.has(kind)) return p.kind === "platform" || members || listed || (isPerson(p) && (access.published ? access.owner === p.subject : mayRead(p, access, sessionId)));
  return p.kind === "platform" || members || listed;
}
