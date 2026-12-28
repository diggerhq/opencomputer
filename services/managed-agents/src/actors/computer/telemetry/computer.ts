// The computer's gateway events (work 054, "Gateway" in the event catalog) that belong to no session, mapped
// onto ComputerDurableObject's seams. A session's own are elsewhere: `dispatch.*` in session-drain.ts,
// `ack.done` and `queue.failed` in the Slack actor, `sessionlog.*` in ./api.ts.
//
//   host socket   host.connected / .disconnected; the telemetry credential in `welcome`
//   subscriptions subscription.* (work 082), from ModelSubscriptions through `subscription`
//   billing       billing.vm_terminated (work 086), from the idle check
//
// Invariants: no hook throws or awaits anything a turn waits for; batches
// leave through `waitUntil`. With telemetry off (gateway.ts) every hook still
// runs and validates, and nothing is sent.

import type { ComputerEdgeEnv } from "../config.js";
import { isPoolId } from "../../../ids/computer-names.js";
import { cityHere } from "../../../deployment-region.js";
import { requestRegion } from "../../../edge/latency.js";
import type { SubscriptionEventName } from "../../../telemetry/catalog.js";
import { credentialId, issueTelemetryCredential } from "../../../telemetry/credential.js";
import type { EventFields } from "../../../telemetry/emitter.js";
import type { Dimensions } from "../../../telemetry/envelope.js";
import { type GatewayTelemetry, gatewayTelemetry } from "../../../telemetry/gateway.js";

/** What a host socket carries across hibernation (durable-object.ts `hello` writes it). */
export interface HostAttachment {
  hostId?: string;
  version?: string;
  /** When its hello arrived (work 054: a connection's lifetime). */
  connectedAt?: number;
  /** The hello's `protocol`, as the host said it. */
  hostProtocol?: number;
  /** The protocol this socket's frames are in, fixed at its hello for as long as it lives: a later build reads them by this, not by what it speaks itself. Absent: from before 9 (ci-link.ts `socketProtocol`). */
  format?: number;
  /** Written before `hostProtocol`: what the build of that time agreed on, which may be less than the host speaks. */
  protocol?: number;
  /** The hello's `features` (work 077: 2, `model-proxy`). */
  features?: string[];
  /** Work 084: false from the hello until its `welcome` is sent; absent on attachments written before the flag (already welcomed). */
  welcomed?: boolean;
}

const ENTRY = "entry:";

/** The tag a host socket is accepted with: the Cloudflare city its upgrade request entered at, when the runtime says. */
export function entryTag(request: Request): string[] {
  const city = requestRegion(request);
  return city && /^[A-Z]{3}$/.test(city) ? [`${ENTRY}${city}`] : [];
}

export interface ComputerTelemetryDeps {
  env: ComputerEdgeEnv;
  waitUntil(promise: Promise<unknown>): void;
  /** The organization this object is bound to, if any. */
  accountId(): string | undefined;
  /** The connected host's socket, if any. */
  socket(): WebSocket | undefined;
}

export class ComputerTelemetry {
  constructor(private readonly deps: ComputerTelemetryDeps) {}

  /** An emitter for work on no single trace (a socket message, an RPC, a lifecycle step). */
  invocation(): GatewayTelemetry {
    return gatewayTelemetry(this.deps.env, { base: { ...this.org(), ...this.host() } });
  }

  /** Send an emitter's batch after the invocation; never delays or fails it. */
  send(t: GatewayTelemetry): void {
    this.deps.waitUntil(t.done());
  }

  /** Run `work` on the caller's emitter, or on one of its own that is sent when the work settles. */
  async within<T>(t: GatewayTelemetry | undefined, work: (t: GatewayTelemetry) => Promise<T>): Promise<T> {
    if (t) return work(t);
    const own = this.invocation();
    try {
      return await work(own);
    } finally {
      this.send(own);
    }
  }

  // ---------------------------------------------------------------- model subscriptions

  /** One model-subscription event (work 082: connect, refresh, 401 verdicts, refusals, the alarm), in its own batch. */
  subscription<N extends SubscriptionEventName>(name: N, fields: EventFields<N>): void {
    const t = this.invocation();
    t.emit(name, fields);
    this.send(t);
  }

  // ---------------------------------------------------------------- billing

  /** `billing.vm_terminated` (work 086): an unpaid computer's VM went, its disks kept. */
  vmTerminated(daysUnpaid: number): void {
    const t = this.invocation();
    t.emit("billing.vm_terminated", { data: { days_unpaid: daysUnpaid } });
    this.send(t);
  }

  // ---------------------------------------------------------------- host socket

  /** How long the host's previous socket (about to be replaced by `ws`) was connected, if there was one. */
  previousConnection(ws: WebSocket, sockets: WebSocket[]): number | undefined {
    let lifetime: number | undefined;
    for (const socket of sockets) {
      if (socket === ws) continue;
      const at = attachment(socket)?.connectedAt;
      if (at) lifetime = Date.now() - at;
    }
    return lifetime;
  }

  /**
   * `host.connected` (after `hello`), with the previous connection's lifetime, and the two ends of the path every
   * frame of this connection takes inside Cloudflare: the city the socket entered at (`tags`, from `entryTag`) and
   * the city this object runs in. The object's city is asked for after the hello, so the row waits for it and the
   * host does not.
   */
  connected(version: string, previous: number | undefined, tags: string[]): void {
    const t = this.invocation();
    const entry = tags.find((tag) => tag.startsWith(ENTRY))?.slice(ENTRY.length);
    this.deps.waitUntil(
      cityHere(this.deps.env).then((city) => {
        t.emit("host.connected", {
          ...(previous !== undefined ? { duration_ms: previous } : {}),
          data: {
            host_version: version,
            ...(entry ? { entry_city: entry } : {}),
            ...(city ? { object_city: city } : {}),
            ...(entry && city ? { same_city: entry === city } : {}),
          },
        });
        return t.done();
      }),
    );
  }

  /** `host.disconnected`: a host socket closed, with how long it was connected. */
  disconnected(ws: WebSocket, code: number): void {
    const host = attachment(ws);
    if (!host?.hostId) return;
    const t = gatewayTelemetry(this.deps.env, { base: { ...this.org(), host_id: host.hostId } });
    t.emit("host.disconnected", {
      ...(host.connectedAt ? { duration_ms: Date.now() - host.connectedAt } : {}),
      data: { ...(host.version ? { host_version: host.version } : {}), close_code: code },
    });
    this.send(t);
  }

  /**
   * The `welcome` field carrying a fresh signed telemetry credential for this
   * host (decision 13), valid 90 days, renewed on every hello. Its
   * organization is the one the host's token is bound to (this object's
   * accountId); pool computers and a gateway without TELEMETRY_SIGNING_KEY
   * get none. Never throws.
   */
  async credential(hostId: string): Promise<{ telemetryCredential?: string; telemetryUrl?: string }> {
    const orgId = this.org().org_id;
    const key = this.deps.env.TELEMETRY_SIGNING_KEY?.trim();
    if (!key || !orgId || !credentialId(orgId) || !credentialId(hostId)) return {};
    try {
      const url = this.deps.env.TELEMETRY_COLLECTOR_URL?.trim();
      return { telemetryCredential: await issueTelemetryCredential(key, { orgId, hostId }), ...(url ? { telemetryUrl: url } : {}) };
    } catch (error) {
      console.error(JSON.stringify({ level: "error", event: "computer.telemetry_credential_failed", message: error instanceof Error ? error.message : "unknown" }));
      return {};
    }
  }

  // ---------------------------------------------------------------- fields

  /** The organization, for an object bound to one (pool computers are not organizations). */
  private org(): Dimensions {
    const accountId = this.deps.accountId();
    return accountId && !isPoolId(accountId) ? { org_id: accountId } : {};
  }

  private host(): Dimensions {
    const socket = this.deps.socket();
    const hostId = socket ? attachment(socket)?.hostId : undefined;
    return hostId ? { host_id: hostId } : {};
  }
}

function attachment(socket: WebSocket): HostAttachment | null {
  try {
    return socket.deserializeAttachment() as HostAttachment | null;
  } catch {
    return null;
  }
}
