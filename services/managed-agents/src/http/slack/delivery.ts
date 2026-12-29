// What became of each request Slack sent the edge (work 216, Track 1): one `slack.delivery` per
// request to the events or interactivity route, with its final result, so a message that never
// reached its organization shows up as a result rather than as nothing. Not counted: a request
// whose actor call hangs until the isolate or its `waitUntil` ends leaves no event.
//
// Invariants: the event is sent from `waitUntil`, never in the way of Slack's answer, and nothing
// here throws. A request that failed verification (or could not be verified: no secret to do it with) is
// untrusted: only the reason is kept, nothing from its body or headers, and at most one such
// event per isolate every REJECTED_EVERY_MS, carrying how many were not sent in between.

import { gatewayTelemetry, SURFACE, type TelemetryEnv } from "../../telemetry/gateway.js";

export type DeliveryRoute = "events" | "interactions";

/**
 * - accepted: the organization's Slack actor took it (`accept` or `interact` returned), also on the stale-link retry
 *   (reason relinked)
 * - ignored: verified, and nothing for the computer to do (a challenge, a bot's message, an event without an id)
 * - unlinked: no organization holds the workspace, or the one asked no longer did (reason stale_link; relinked_unlinked
 *   when the organization asked on the retry turned it down too)
 * - revoked: the app was uninstalled or its token revoked
 * - failed: the actor call or the workspace lookup (reason team_lookup) threw; an event's `accept` only after its
 *   retryable errors ran out (tries)
 * - rejected: the signature or the body did not verify or parse
 * - unconfigured: no signing secret, so nothing could be verified
 */
export type DeliveryResult = "accepted" | "ignored" | "unlinked" | "revoked" | "failed" | "rejected" | "unconfigured";

export interface DeliveryFields {
  /** The workspace's organization, once known. */
  org?: string;
  /** Slack's team id, once the body is verified. */
  team?: string;
  /** A published bot's own app, by its attempt (`bsa_…`); absent for the organization's app. Sealed in the address, so known before the body is verified. */
  app?: string;
  /** What was delivered: the parsed event's kind, or the interaction's type. */
  kind?: string;
  /** A direct message to the app. */
  dm?: boolean;
  /** Slack's event id (events route). */
  eventId?: string;
  /** Why the result: a short code, never content. */
  reason?: string;
  /** Calls of the actor made: Cloudflare's retryable errors are tried again (`retried`, up to 3), and a stale link asks a second organization. */
  tries?: number;
}

export interface Delivery {
  /** Fill in what is known so far; later values win. */
  set(fields: DeliveryFields): void;
  /** The final result: the event is emitted once, and later calls do nothing. Never throws. */
  end(result: DeliveryResult, fields?: DeliveryFields, error?: unknown): void;
}

export const REJECTED_EVERY_MS = 10_000;
/** The reason of a request whose signature did not verify: untrusted, so rate-limited and stripped. */
export const UNVERIFIED = "invalid_signature";
/** One sent to an address of a bot's own app that we did not make: as untrusted. */
export const UNKNOWN_ADDRESS = "unknown_address";
/** One of ours, whose app is gone here or has no secret that opens: nothing is left to verify it with. */
export const APP_GONE = "app_gone";
/** Slack's check of a bot's address while its app is being made, before we have the secret. */
export const UNSIGNED = "unsigned";
/** More than a bot's app may be sent in a minute (app-requests.ts): refused before anyone verified it. */
export const TOO_MANY = "too_many_requests";
/** Verified, and one more than may wait for a bot's app: Slack is to send it again. */
export const TOO_MANY_WAITING = "too_many_waiting";
const UNTRUSTED = new Set<string | undefined>([UNVERIFIED, UNKNOWN_ADDRESS, APP_GONE, UNSIGNED, TOO_MANY]);
const ERROR_CHARS = 200;

/** Untrusted results this isolate did not send since the last one it sent. */
const untrusted = { sentAt: -Infinity, skipped: 0 };

/** Tests only: start the untrusted limit afresh. */
export function forgetUntrusted(): void {
  untrusted.sentAt = -Infinity;
  untrusted.skipped = 0;
}

const colo = (request: Request): string | undefined => {
  const c = (request as Request & { cf?: { colo?: unknown } }).cf?.colo;
  return typeof c === "string" && c ? c : undefined;
};

export function slackDelivery(
  env: TelemetryEnv,
  request: Request,
  route: DeliveryRoute,
  context: ExecutionContext,
  now: () => number = Date.now,
): Delivery {
  const startedAt = now();
  const known: DeliveryFields = {};
  let ended = false;
  return {
    set(fields) {
      Object.assign(known, fields);
    },
    end(result, fields = {}, error) {
      if (ended) return;
      ended = true;
      try {
        Object.assign(known, fields);
        const at = now();
        const before = result === "unconfigured" || UNTRUSTED.has(known.reason);
        let skipped = 0;
        if (before) {
          if (at - untrusted.sentAt < REJECTED_EVERY_MS) return void untrusted.skipped++;
          skipped = untrusted.skipped;
          untrusted.sentAt = at;
          untrusted.skipped = 0;
        }
        const region = colo(request);
        const t = gatewayTelemetry(env, { ...(region ? { region } : {}) });
        const retries = before ? 0 : Number(request.headers.get("x-slack-retry-num") ?? 0) || 0;
        t.emit("slack.delivery", {
          surface: SURFACE,
          ...(known.org ? { org_id: known.org } : {}),
          ...(known.team ? { surface_workspace_id: known.team } : {}),
          duration_ms: Math.max(0, at - startedAt),
          ...(result === "failed" ? { outcome: "failed", error_type: "unknown" } : { outcome: "completed" }),
          data: {
            route,
            result,
            ...(known.reason ? { reason: known.reason } : {}),
            ...(known.app ? { app: known.app } : {}),
            ...(before
              ? skipped ? { skipped } : {}
              : {
                  ...(known.kind ? { kind: known.kind } : {}),
                  ...(known.dm ? { dm: true } : {}),
                  ...(known.eventId ? { surface_event_id: known.eventId } : {}),
                  ...(known.tries ? { tries: known.tries } : {}),
                  ...(retries > 0 ? { redelivery: retries, redelivery_reason: request.headers.get("x-slack-retry-reason") || "unknown" } : {}),
                }),
            ...(error !== undefined ? { error: (error instanceof Error ? error.message : String(error)).slice(0, ERROR_CHARS) } : {}),
          },
        });
        context.waitUntil(t.done());
      } catch {
        // Telemetry never fails the delivery it describes.
      }
    },
  };
}
