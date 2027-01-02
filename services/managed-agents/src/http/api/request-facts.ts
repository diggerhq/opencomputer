// What one request's `httpapi.request` reports (work 084 instrumentation, Q3/Q4): its route family and op,
// status, error code, the time awaiting actors, and the events an events read delivered. Never a path, query, body or key.

import type { RequestIdentity } from "../../edge/auth.js";
import { isSessionId } from "../../ids/session-ids.js";
import { gatewayTelemetry, type TelemetryEnv } from "../../telemetry/gateway.js";
import type { Reply } from "./reply.js";

/** What one request's `httpapi.request` reports, filled on the way. */
export interface RequestFacts {
  op: string;
  via?: string;
  member?: string;
  sessionId?: string;
  /** Time awaiting actors other than the SessionLog / the SessionLog, ms (`timedActors`). */
  doMs: number;
  logMs: number;
  /** events.list: events returned, and now − createdAt of the first and last. */
  events?: number;
  oldestAgeMs?: number;
  newestAgeMs?: number;
  replayed?: boolean;
  errorCode?: string;
}

/** The closed route families of `httpapi.request` and `edge.request` (the catalog's list). */
export function routeFamily(op: string): string {
  if (op === "list" || op === "create" || op === "get" || op === "patch" || op === "capabilities" || op.startsWith("aside.")) return "sessions";
  if (op.startsWith("sessions.")) return "control";
  if (op === "events.list") return "events";
  if (op.startsWith("turns.")) return "turns";
  if (op.startsWith("asks.")) return "asks";
  if (op.startsWith("subagents.")) return "subagents";
  if (op === "ticket") return "tickets";
  if (op === "secrets" || op.startsWith("secrets.")) return "secrets";
  if (op.startsWith("connections.")) return "connections";
  if (op.startsWith("work.") || op === "mutate") return "work";
  if (op === "feed" || op === "occurrences" || op === "live") return "feed";
  if (op.startsWith("attachments.")) return "attachments";
  if (op.startsWith("schedules.")) return "schedules";
  return "other";
}

const OPS = new Set([
  "me", "prepare", "ticket", "settings.get", "settings.patch", "ci.get", "machines.get", "machines.preview", "secrets", "secrets.list", "secrets.events", "secrets.put", "secrets.delete", "secrets.session.put", "secrets.session.list", "secrets.session.delete", "connections.session.get", "connections.session.grant", "list", "create", "get", "patch", "capabilities",
  "aside.set", "aside.clear",
  "sessions.interrupt", "sessions.compact", "sessions.suspend", "sessions.resume",
  "turns.send", "turns.list", "turns.get", "turns.cancel", "events.list",
  "asks.list", "asks.get", "asks.answer", "asks.dismiss", "subagents.list", "subagents.get", "subagents.stop",
  "work.repository.get", "work.repository.put", "work.repositories",
  "feed", "occurrences", "telemetry", "mutate", "work.ask", "work.threads", "work.thread", "work.overview", "work.page", "work.start", "work.links", "work.doc", "work.doc.revisions", "work.review", "work.search",
  "attachments.list", "attachments.get", "attachments.delete", "attachments.put", "attachments.complete", "attachments.fail", "attachments.url", "attachments.slack",
  "schedules.create", "schedules.list", "schedules.listAll", "schedules.get", "schedules.update", "schedules.end", "schedules.runs.create", "schedules.runs.list", "schedules.runs.get",
]);

/** The request's one `httpapi.request`; never throws, never awaited. */
export function requestFact(env: TelemetryEnv, identity: RequestIdentity, method: string, out: Reply, status: number, waitUntil: ((p: Promise<unknown>) => void) | undefined): void {
  try {
    const f = out.facts;
    const ms = Math.round(performance.now() - out.started);
    const t = gatewayTelemetry(env, { base: { org_id: identity.accountId } });
    const op = OPS.has(f.op) ? f.op : "other";
    const code = f.errorCode && /^[a-z][a-z0-9_]{0,63}$/.test(f.errorCode) ? f.errorCode : f.errorCode ? "other" : undefined;
    t.emit("httpapi.request", {
      surface: f.via === "opc" ? "cli" : "api",
      ...(f.sessionId && isSessionId(f.sessionId) ? { session_key: f.sessionId } : {}),
      ...(f.member ? { person_id: f.member } : {}),
      duration_ms: ms,
      outcome: status < 400 ? "completed" : "failed",
      ...(code ? { error_type: "unknown" as const, error_code: code } : {}),
      data: {
        route: routeFamily(op),
        op,
        method: ["GET", "POST", "PATCH", "PUT", "DELETE"].includes(method) ? method : "other",
        status,
        do_ms: Math.round(f.doMs),
        log_ms: Math.round(f.logMs),
        // Before `duration_ms` begins: the door's time for a session's key (edge/session-key-door.ts).
        ...(identity.doorMs !== undefined ? { door_ms: Math.round(identity.doorMs) } : {}),
        ...(f.events !== undefined ? { events: f.events, empty: f.events === 0 } : {}),
        ...(f.oldestAgeMs !== undefined ? { oldest_age_ms: f.oldestAgeMs } : {}),
        ...(f.newestAgeMs !== undefined ? { newest_age_ms: f.newestAgeMs } : {}),
        ...(f.replayed ? { replayed: true } : {}),
      },
    });
    const done = t.done();
    if (waitUntil) waitUntil(done);
  } catch {
    // Telemetry never fails the request.
  }
}

/**
 * A request's bindings and Computer stub, with the time each actor's calls take in the request's facts: the
 * SessionLog's as `logMs`, any other's as `doMs`, calls that overlap counted once. Applied where a request enters
 * (dispatch.ts), so a handler calls an actor and says nothing of time. LIVE is left as it is: a socket's upgrade is
 * no wait.
 */
export function timedActors<E extends object, C extends object>(bindings: E, computer: C, facts: RequestFacts): { env: E; computer: C } {
  const actor = waitClock(facts, "doMs");
  const log = waitClock(facts, "logMs");
  const env = { ...bindings } as Record<string, unknown>;
  for (const [key, clock] of [["ORGS", actor], ["COMPUTERS", actor], ["SLACK", actor], ["ACCOUNTS", actor], ["CI_QUEUE", actor], ["SESSION_LOG", log]] as const) {
    const namespace = env[key] as DurableObjectNamespace | undefined;
    // A moved Computer or log is reached by id after the named call. Time both stubs
    // and keep the placement options and the native namespace receiver on each hop.
    if (namespace) env[key] = {
      getByName: (name, options) => timedStub(options ? namespace.getByName(name, options) : namespace.getByName(name), clock),
      idFromString: (id) => namespace.idFromString(id),
      get: (id, options) => timedStub(options ? namespace.get(id, options) : namespace.get(id), clock),
    } satisfies Pick<DurableObjectNamespace, "getByName" | "idFromString" | "get">;
  }
  return { env: env as E, computer: timedStub(computer, actor) };
}

type WaitClock = (call: PromiseLike<unknown>) => void;

/** Adds to the facts the time with at least one of its calls open. */
function waitClock(facts: RequestFacts, into: "doMs" | "logMs"): WaitClock {
  let open = 0;
  let began = 0;
  return (call) => {
    if (open++ === 0) began = performance.now();
    const settled = () => {
      if (--open === 0) facts[into] += performance.now() - began;
    };
    call.then(settled, settled);
  };
}

function timedStub<T extends object>(stub: T, clock: WaitClock): T {
  return new Proxy(stub, {
    get(target, key) {
      const methods = target as Record<PropertyKey, unknown>;
      if (typeof methods[key] !== "function") return methods[key];
      return (...args: unknown[]) => {
        // Called on the stub itself, which an RPC method needs.
        const call = (methods as Record<PropertyKey, (...a: unknown[]) => unknown>)[key]!(...args);
        if (typeof (call as PromiseLike<unknown> | undefined)?.then === "function") clock(call as PromiseLike<unknown>);
        return call;
      };
    },
  });
}

/** events.list's delivered events and their age (now − createdAt), for `httpapi.request`. */
export function delivered(facts: RequestFacts, events: ReadonlyArray<{ createdAt: string }>): void {
  facts.events = events.length;
  if (!events.length) return;
  const now = Date.now();
  const age = (at: string) => {
    const t = Date.parse(at);
    return Number.isFinite(t) ? Math.max(0, Math.round(now - t)) : undefined;
  };
  const oldest = age(events[0]!.createdAt);
  const newest = age(events[events.length - 1]!.createdAt);
  if (oldest !== undefined) facts.oldestAgeMs = oldest;
  if (newest !== undefined) facts.newestAgeMs = newest;
}
