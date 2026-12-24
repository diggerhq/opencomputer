// Facts for the PostHog funnel events Org emits when a session is created or
// shared. Ids and low-cardinality tokens only: never the prompt, a repo name,
// an email, or a channel.

import type { Origin } from "../../api-objects/objects.js";
import type { Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { readSession } from "./records.js";
import { parse } from "./parse-json.js";

export type SessionSurface = "web" | "slack" | "cli" | "api" | "automation";

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const TOKEN = /^[A-Za-z0-9_.:-]{1,40}$/;

/** Where a session was started, for funnels. An agent's own thread is automation. */
export function sessionSurface(kind: string, via: string, originType: string): SessionSurface {
  if (kind === "agent" || kind === "platform") return "automation";
  if (originType === "slack" || via === "slack") return "slack";
  if (originType === "opc" || via === "opc") return "cli";
  if (originType === "dashboard" || originType === "app" || via === "dashboard" || via === "app") return "web";
  return "api";
}

/**
 * The prompt's source: a caller-supplied token (`metadata.prompt_source` or
 * `metadata.template`), else a fixed label. Anything with a slash, space or
 * `@` is dropped so a URL or an address never becomes a property.
 */
export function promptSource(input: {
  surface: SessionSurface;
  role: string | null;
  metadata: Record<string, string> | null;
  hasInput: boolean;
}): string {
  const meta = input.metadata ?? {};
  for (const key of ["prompt_source", "template"] as const) {
    const value = meta[key];
    if (value && TOKEN.test(value)) return value;
  }
  if (input.role === "start") return "composer";
  if (input.surface === "slack") return "slack";
  if (input.surface === "automation") return "agent";
  if (input.hasInput) return "prompt";
  return "none";
}

export interface AnalyticsIdentity {
  distinctId: string;
  person: boolean;
}

/** The PostHog person. Dashboard and API creates pass the users.id the web app
 * identifies; Slack keeps its subject. Agents are the org, not a person. */
export function analyticsIdentity(p: Pick<Principal, "kind" | "subject" | "org">, analyticsUserId?: string): AnalyticsIdentity {
  if (p.kind === "agent" || p.kind === "platform") return { distinctId: `org:${p.org}`, person: false };
  if (analyticsUserId && SAFE_ID.test(analyticsUserId)) return { distinctId: analyticsUserId, person: true };
  if (SAFE_ID.test(p.subject)) return { distinctId: p.subject, person: true };
  return { distinctId: `org:${p.org}`, person: false };
}

export interface SessionCreatedFact {
  distinctId: string;
  person: boolean;
  firstSlack: boolean;
  workspace: string | null;
  properties: Record<string, string | number | boolean>;
}

function count(sql: Sql, query: string, ...args: unknown[]): number {
  const raw = sql.exec<{ c: number | bigint }>(query, ...args)[0]?.c;
  const n = typeof raw === "bigint" ? Number(raw) : raw;
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

/** Properties of a session that was just inserted. Null when the row is gone. */
export function sessionCreatedFact(
  sql: Sql,
  p: Principal,
  sessionId: string,
  opts: { analyticsUserId?: string; hasInput: boolean },
): SessionCreatedFact | null {
  const s = readSession(sql, sessionId);
  if (!s) return null;
  const origin = parse<Origin>(s.origin, { type: "api", client: null, slack: null });
  const metadata = parse<Record<string, string> | null>(s.metadata, null);
  const surface = sessionSurface(p.kind, p.via, origin.type);
  const mine = count(sql, "SELECT COUNT(*) AS c FROM session WHERE owner = ? AND role IS NOT 'actor'", s.owner);
  const total = count(sql, "SELECT COUNT(*) AS c FROM session WHERE role IS NOT 'actor'");
  const slackSessions = count(sql, "SELECT COUNT(*) AS c FROM session WHERE slack_thread_key IS NOT NULL AND role IS NULL");
  const knowledge = sql.exec<{ knowledge: string | null }>("SELECT knowledge FROM meta WHERE k = 1")[0]?.knowledge ?? null;
  const who = analyticsIdentity(p, opts.analyticsUserId);
  const template = metadata?.template && TOKEN.test(metadata.template) ? metadata.template : undefined;
  const slackOrigin = origin.type === "slack" && origin.slack != null && p.kind !== "agent";
  return {
    distinctId: who.distinctId,
    person: who.person,
    firstSlack: slackOrigin && slackSessions === 1,
    workspace: origin.slack?.teamId ?? null,
    properties: {
      surface,
      session_id: s.id,
      is_first_session_for_user: mine === 1,
      is_first_session_for_org: total === 1,
      session_index_for_user: mine,
      has_repo: Boolean(knowledge),
      prompt_source: promptSource({ surface, role: s.role, metadata, hasInput: opts.hasInput }),
      ...(template ? { template } : {}),
    },
  };
}

export interface ShareFact {
  distinctId: string;
  person: boolean;
  properties: Record<string, string | number | boolean>;
}

/** A session's access was widened (`access` on a patch, or `thread.writers`). */
export function shareFact(p: Principal, sessionId: string, mode: string, peopleCount: number): ShareFact {
  const who = analyticsIdentity(p);
  const surface = sessionSurface(p.kind, p.via, p.via);
  return {
    distinctId: who.distinctId,
    person: who.person,
    properties: {
      session_id: sessionId,
      mode: mode === "org" || mode === "people" || mode === "owner" ? mode : "people",
      people_count: Math.max(0, Math.floor(peopleCount)),
      surface,
    },
  };
}
