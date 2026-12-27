// The API's routes (work 084, spec 37), once: each route's method, path, op, the scope it needs and whether the actors
// of tracks and threads serve it. Matching, scopes and `ACTOR_OPS` are read from `API_ROUTES`; the mutations' routes are
// their own table's (actors/org/mutations/table.ts), matched first under `/work`.
//
// A path is literal segments and `{name}` segments. `{sessionId}` and `{sub}` fill the route's fields of those names,
// `{_}` takes any segment and keeps nothing, and any other name is an argument (`args`). The first route that matches
// wins, so the order below is the order routes are tried in.
//
// This is the whole API and its only gate: the opencomputer edge asserts who calls and forwards every `/computer/*`
// request here as it came, and a request of the API surface reaches nothing under `/v1/computer` that is not a row
// here (`offApiTable`, run first in edge/index.ts).

import { EDGE_MUTATIONS, matchMutation } from "../../actors/org/contract.js";
import type { ApiScope } from "../../api-objects/objects.js";
import { isId, isSessionId } from "../../ids/session-ids.js";

export interface Route {
  op: string;
  sessionId?: string;
  sub?: string;
  /** `mutate`: the mutation (spec 39) and its arguments from the path. */
  name?: string;
  args?: Record<string, string>;
}

export interface ApiRoute {
  method: string;
  path: string;
  op: string;
  /** What a caller's key needs; null when any caller may. */
  scope: ApiScope | null;
  /** Served by the actors of tracks and threads, not the Computer object. */
  actors?: true;
}

const R = "sessions:read";
const W = "sessions:write";
const WR = "work:read";
const WW = "work:write";
const SW = "secrets:write";

export const API_ROUTES: readonly ApiRoute[] = [
  { method: "GET", path: "/me", op: "me", scope: null },
  // The organization's settings for sessions (sessions.mdx#organization-default): Org's.
  { method: "GET", path: "/settings", op: "settings.get", scope: null, actors: true },
  { method: "PATCH", path: "/settings", op: "settings.patch", scope: W, actors: true },
  { method: "POST", path: "/tickets", op: "ticket", scope: null },
  // The organization's CI runners (work 168, ci-status.ts): its CiQueue and GitHub runner permission.
  { method: "GET", path: "/ci", op: "ci.get", scope: R, actors: true },
  // Secret writes: organization and session layers; personal secrets remain unavailable over HTTP.
  { method: "GET", path: "/secrets", op: "secrets.list", scope: R },
  { method: "GET", path: "/secrets/{sub}/events", op: "secrets.events", scope: R },
  { method: "PUT", path: "/organization/secrets/{sub}", op: "secrets.put", scope: SW },
  { method: "DELETE", path: "/organization/secrets/{sub}", op: "secrets.delete", scope: SW },
  { method: "PUT", path: "/me/secrets/{_}", op: "secrets", scope: SW },
  { method: "DELETE", path: "/me/secrets/{_}", op: "secrets", scope: SW },
  // The same for every session, so the new-session screen can read it before there is one.
  { method: "GET", path: "/capabilities", op: "capabilities", scope: R },
  { method: "GET", path: "/feed", op: "feed", scope: R, actors: true },
  { method: "GET", path: "/occurrences", op: "occurrences", scope: R, actors: true },
  { method: "GET", path: "/live", op: "live", scope: R, actors: true },
  // The app's own measurements (design 022, 8.2; app-telemetry.ts).
  { method: "POST", path: "/telemetry", op: "telemetry", scope: R },
  // A person started typing a new thread's first message: their clones are fetched meanwhile (work 184).
  { method: "POST", path: "/prepare", op: "prepare", scope: W },
  { method: "POST", path: "/slack/threads/{sub}/messages", op: "slack.post", scope: W, actors: true },
  { method: "POST", path: "/slack/channels/{sub}/messages", op: "slack.post_channel", scope: W, actors: true },

  // The Work API (spec 37): tracks and threads, and the knowledge repository setting, all Org's.
  { method: "GET", path: "/work/threads", op: "work.threads", scope: WR, actors: true },
  { method: "GET", path: "/work/threads/{sid}", op: "work.thread", scope: WR, actors: true },
  // The page as a person sees it (design 026 4.3).
  { method: "GET", path: "/work/threads/{sid}/page", op: "work.page", scope: WR, actors: true },
  // What its own agent's runner starts it from (design 028 5.1); not in the public docs.
  { method: "GET", path: "/work/threads/{sid}/start", op: "work.start", scope: WR, actors: true },
  // The links in it and to it, and its highlights (work 194).
  { method: "GET", path: "/work/threads/{sid}/links", op: "work.links", scope: WR, actors: true },
  // The Doc of the top-level thread above it (design 026 6.3).
  { method: "GET", path: "/work/threads/{sub}/doc", op: "work.doc", scope: WR, actors: true },
  { method: "GET", path: "/work/threads/{sub}/doc/revisions", op: "work.doc.revisions", scope: WR, actors: true },
  { method: "GET", path: "/work/threads/{sub}/doc/revisions/{rev}", op: "work.doc.revisions", scope: WR, actors: true },
  { method: "GET", path: "/work/tracks/{sub}/doc", op: "work.doc", scope: WR, actors: true },
  { method: "GET", path: "/work/tracks/{sub}/doc/revisions", op: "work.doc.revisions", scope: WR, actors: true },
  { method: "GET", path: "/work/tracks/{sub}/doc/revisions/{rev}", op: "work.doc.revisions", scope: WR, actors: true },
  // A session's cloud simulator or emulator (devices.ts): its agent's, on the server's Limrun account.
  { method: "POST", path: "/work/devices", op: "work.device.start", scope: WW, actors: true },
  { method: "DELETE", path: "/work/devices/{sub}", op: "work.device.stop", scope: WW, actors: true },
  { method: "DELETE", path: "/work/devices", op: "work.device.stop_all", scope: WW, actors: true },
  { method: "POST", path: "/work/tell-track", op: "work.tell", scope: WW, actors: true },
  { method: "GET", path: "/work/results/{sub}/diff", op: "work.diff", scope: WR, actors: true },
  { method: "GET", path: "/work/results/{sub}/review", op: "work.review", scope: WR, actors: true },
  { method: "GET", path: "/work/results/{sub}/file", op: "work.file", scope: WR, actors: true },
  // A person stops the device a device result shows (devices.ts).
  { method: "POST", path: "/work/results/{sub}/stop", op: "work.device.halt", scope: WW, actors: true },
  { method: "GET", path: "/work/overview", op: "work.overview", scope: WR, actors: true },
  { method: "GET", path: "/work/search", op: "work.search", scope: WR, actors: true },
  { method: "GET", path: "/work/repository", op: "work.repository.get", scope: WR, actors: true },
  { method: "PUT", path: "/work/repository", op: "work.repository.put", scope: WW, actors: true },
  { method: "GET", path: "/work/repositories", op: "work.repositories", scope: WR, actors: true },

  { method: "GET", path: "/schedules", op: "schedules.listAll", scope: R, actors: true },
  { method: "GET", path: "/sessions", op: "list", scope: R, actors: true },
  { method: "POST", path: "/sessions", op: "create", scope: W, actors: true },
  { method: "GET", path: "/sessions/{sessionId}", op: "get", scope: R, actors: true },
  { method: "PATCH", path: "/sessions/{sessionId}", op: "patch", scope: W, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/capabilities", op: "capabilities", scope: R },
  // Set aside (work-tracking 3.8): the Computer DO's own column, never the writer.
  { method: "PUT", path: "/sessions/{sessionId}/aside", op: "aside.set", scope: W, actors: true },
  { method: "DELETE", path: "/sessions/{sessionId}/aside", op: "aside.clear", scope: W, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/interrupt", op: "sessions.interrupt", scope: W, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/compact", op: "sessions.compact", scope: W, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/suspend", op: "sessions.suspend", scope: W, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/resume", op: "sessions.resume", scope: W, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/turns", op: "turns.send", scope: W, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/turns", op: "turns.list", scope: R, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/turns/{sub}", op: "turns.get", scope: R, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/turns/{sub}/cancel", op: "turns.cancel", scope: W, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/events", op: "events.list", scope: R, actors: true },
  // Inspect (work 026, 7.3): tokens per turn, SessionLog's; the machine's state, the Computer's, never waking it.
  { method: "GET", path: "/sessions/{sessionId}/usage", op: "usage.get", scope: R, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/computer", op: "computer.get", scope: R },
  { method: "GET", path: "/sessions/{sessionId}/asks", op: "asks.list", scope: R, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/asks/{sub}", op: "asks.get", scope: R, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/asks/{sub}/answer", op: "asks.answer", scope: "asks:answer", actors: true },
  { method: "POST", path: "/sessions/{sessionId}/asks/{sub}/dismiss", op: "asks.dismiss", scope: "asks:answer", actors: true },
  { method: "GET", path: "/sessions/{sessionId}/subagents", op: "subagents.list", scope: R, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/subagents/{sub}", op: "subagents.get", scope: R, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/subagents/{sub}/stop", op: "subagents.stop", scope: W, actors: true },
  // Schedules (design 027 8.2): Org's, served by http/api/schedule-routes.ts.
  { method: "GET", path: "/sessions/{sessionId}/schedules", op: "schedules.list", scope: R, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/schedules", op: "schedules.create", scope: W, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/schedules/{scheduleId}", op: "schedules.get", scope: R, actors: true },
  { method: "PATCH", path: "/sessions/{sessionId}/schedules/{scheduleId}", op: "schedules.update", scope: W, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/schedules/{scheduleId}/end", op: "schedules.end", scope: W, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/schedules/{scheduleId}/runs", op: "schedules.runs.list", scope: R, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/schedules/{scheduleId}/runs", op: "schedules.runs.create", scope: W, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/schedules/{scheduleId}/runs/{runId}", op: "schedules.runs.get", scope: R, actors: true },
  // Attachments (work 126, section 4): Org's rows and the object store, served by http/api/attachment-routes.ts.
  { method: "GET", path: "/sessions/{sessionId}/attachments", op: "attachments.list", scope: R, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/attachments/{sub}", op: "attachments.get", scope: R, actors: true },
  { method: "DELETE", path: "/sessions/{sessionId}/attachments/{sub}", op: "attachments.delete", scope: W, actors: true },
  { method: "PUT", path: "/sessions/{sessionId}/attachments/{sub}", op: "attachments.put", scope: W, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/attachments/{sub}/complete", op: "attachments.complete", scope: W, actors: true },
  { method: "POST", path: "/sessions/{sessionId}/attachments/{sub}/fail", op: "attachments.fail", scope: W, actors: true },
  { method: "GET", path: "/sessions/{sessionId}/attachments/{sub}/url", op: "attachments.url", scope: R, actors: true },
  // A connection ask in the app (work 080): the caller's connections for a service, and a grant of one.
  { method: "GET", path: "/sessions/{sessionId}/connections/{sub}", op: "connections.session.get", scope: R },
  { method: "POST", path: "/sessions/{sessionId}/connections/{sub}", op: "connections.session.grant", scope: W },
  { method: "GET", path: "/sessions/{sessionId}/secrets", op: "secrets.session.list", scope: R },
  { method: "PUT", path: "/sessions/{sessionId}/secrets/{sub}", op: "secrets.session.put", scope: SW },
  { method: "DELETE", path: "/sessions/{sessionId}/secrets/{sub}", op: "secrets.session.delete", scope: SW },
  // What the computer may use (work 080, edge/computer-service-connections.ts): people list, grant and revoke; it judges who.
  { method: "GET", path: "/service-connections", op: "service-connections.list", scope: R },
  { method: "POST", path: "/service-connections", op: "service-connections.grant", scope: W },
  { method: "DELETE", path: "/service-connections", op: "service-connections.revoke", scope: W },
];

/** The ops a mutation's route answers with (`matchApiRoute`), and their scope: every one writes work. */
const MUTATION_OPS = ["mutate", "work.merge", "work.revert"] as const;

const SPLIT = API_ROUTES.map((route) => ({ route, parts: route.path.split("/").filter(Boolean) }));

/** A path id's shape, by its argument's name: a malformed one is `not_found`. */
export const PATH_ID: Record<string, (value: string) => boolean> = {
  sid: isSessionId,
  tid: (v) => isId("trk", v),
  resultId: (v) => isId("res", v),
  proposalId: (v) => isId("prp", v),
  opId: (v) => isId("op", v),
  needId: (v) => isId("nd", v),
  scheduleId: (v) => isId("sch", v),
  runId: (v) => isId("run", v),
  key: (v) => /^[A-Za-z0-9_.:-]{1,64}$/.test(v),
  rev: (v) => /^(0|[1-9]\d{0,8})$/.test(v),
};

/**
 * One path segment: an id (`cs_…`, `trk_…`, a client-chosen session id, a foreign `toolu_…`, a Slack thread key), a
 * name or a literal. Read decoded (the runner escapes a thread key's colons): no dot first, no slash, no `%` and never
 * empty, so no segment reads as another path, or as another value when decoded again, wherever it is used.
 */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._~:-]{0,199}$/;

/**
 * A path's segments, raw and decoded once; null when one is malformed. A literal matches its raw segment and a
 * parameter takes the decoded one, so `/liv%65` or `/service%2Dconnections` is no route, as it is to api-edge and to
 * the handler behind it, while an escaped id (`T1%3AC1%3A1.2`) is handed on as `T1:C1:1.2`.
 */
function segmentsOf(suffix: string): { raw: string; value: string }[] | null {
  if (!suffix.startsWith("/")) return null;
  const segments: { raw: string; value: string }[] = [];
  for (const raw of suffix.slice(1).split("/")) {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!SEGMENT.test(value)) return null;
    segments.push({ raw, value });
  }
  return segments;
}

const decodedOf = (args: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(args).map(([k, v]) => [k, decodeURIComponent(v)]));

/**
 * `METHOD /suffix` → the route, its ids and arguments decoded; null when it is not one of the API's, or a segment is
 * malformed.
 */
export function matchApiRoute(method: string, suffix: string): Route | null {
  const segments = segmentsOf(suffix);
  if (!segments) return null;
  if (segments[0]!.raw === "work") {
    const found = matchMutation(method, suffix);
    const mutation = found && { ...found, args: decodedOf(found.args) };
    // GitHub's first, then Org's: a route of its own (result-merge.ts), `work.merge` or `work.revert`.
    if (mutation && EDGE_MUTATIONS.has(mutation.name)) return { op: `work.${mutation.name.split(".")[1]!}`, sub: mutation.args.resultId! };
    if (mutation) return { op: "mutate", ...mutation };
  }
  for (const { route, parts } of SPLIT) {
    if (route.method !== method || parts.length !== segments.length) continue;
    const found: Route = { op: route.op };
    let args: Record<string, string> | undefined;
    let same = true;
    for (let i = 0; same && i < parts.length; i++) {
      const part = parts[i]!;
      const { raw, value } = segments[i]!;
      if (!part.startsWith("{")) same = part === raw;
      else if (part === "{sessionId}") found.sessionId = value;
      else if (part === "{sub}") found.sub = value;
      else if (part !== "{_}") (args ??= {})[part.slice(1, -1)] = value;
    }
    if (same) return args ? { ...found, args } : found;
  }
  return null;
}

const SCOPES = new Map<string, ApiScope | null>([...API_ROUTES.map((r) => [r.op, r.scope] as const), ...MUTATION_OPS.map((op) => [op, "work:write"] as const)]);

/** The scope a route needs; an op not in the table needs `sessions:write`. */
export function scopeOf(op: string): ApiScope | null {
  const scope = SCOPES.get(op);
  return scope === undefined ? W : scope;
}

/** The routes served by the actors of tracks and threads, not the Computer object. */
export const ACTOR_OPS: ReadonlySet<string> = new Set([...API_ROUTES.filter((r) => r.actors).map((r) => r.op), ...MUTATION_OPS]);
