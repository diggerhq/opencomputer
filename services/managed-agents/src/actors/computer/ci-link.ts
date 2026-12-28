// CI runners (work 168 PR 4), the Computer's side: the CI queue's requests to
// oc-ci on the host as `ci-*` frames, each awaited until its `ci-result`, and
// the protocol the host and this gateway agreed on in the welcome.
//
// Invariants:
// - A `ci-*` frame goes only to a welcomed host whose agreed protocol is
//   CALVIN_CI_PROTOCOL or more; to any other the answer is `unavailable` at
//   once, nothing sent.
// - Every ask settles: with the host's `ci-result`, `unavailable` when the
//   socket closes, or `timeout` after CI_ASK_TIMEOUT_MS. Nothing throws.
// - A JIT config is passed through, never logged or kept here.
// - The agreed protocol is the host's own number, taken or refused at its
//   hello and kept on the socket's attachment as `format`: a socket outlives a
//   deploy, and its frames stay in the format it was welcomed with. Without
//   `format` (a build before 9 welcomed it), 6 to 8 only add to one another, so
//   `hostProtocol` says it; one from before `hostProtocol` holds only what was
//   agreed then. A 9 or more that no `format` confirms is not known: a build
//   that spoke 8 may have welcomed it.

import {
  CALVIN_CI_PROTOCOL,
  CALVIN_PROTOCOL_MIN,
  CALVIN_ACTOR_PROTOCOL,
  CALVIN_PROTOCOL_VERSION,
  SESSION_PROTOCOL,
  UPGRADE_REQUIRED,
  type CalvinGatewayToHost,
  type CalvinGatewayToHostCi,
  type CalvinHostToGatewayCi,
} from "../../host-protocol/frames.js";
import type { CalvinApiError } from "../../host-protocol/api-shapes.js";
import type { CalvinSessionSpec } from "../../host-protocol/session.js";
import type { HostAttachment } from "./telemetry/computer.js";
import type { CiAnswer, CiAsk } from "./contract.js";

/** How long an ask waits for the host's answer. An assign restores a clone first; oc-ci answers once it is placed. */
export const CI_ASK_TIMEOUT_MS = 60_000;

/** The close code that has a host dial again and say hello: any it does not act on would do. */
export const HOST_AGAIN = 4011;

/** What an attachment says of its socket's frames; undefined when nothing says, or when this build does not read them (a rollback). */
function formatOf(a: HostAttachment | null): number | undefined {
  if (typeof a?.format === "number") return a.format <= CALVIN_PROTOCOL_VERSION ? a.format : undefined;
  if (typeof a?.hostProtocol === "number") return a.hostProtocol < SESSION_PROTOCOL ? a.hostProtocol : undefined;
  return typeof a?.protocol === "number" ? a.protocol : undefined;
}

/**
 * Why a connected host at `protocol` does not get this session: a person's actor needs one that knows the role. `stale`:
 * the number is an older gateway's, and the host may speak more; it is asked again (`staleProtocol`), and the turn waits for it.
 */
export function actorRefusal(session: Pick<CalvinSessionSpec, "role">, protocol: number | undefined, stale = false): CalvinApiError | undefined {
  if (session.role?.name !== "actor" || protocol === undefined || protocol >= CALVIN_ACTOR_PROTOCOL) return undefined;
  if (stale) return { code: "computer_unavailable", message: "The computer's host is connecting again.", status: 503, retryable: true };
  return { code: "computer_outdated", message: "This computer's host is too old to run a person's actor. It updates itself.", status: 503, retryable: true };
}

/** The protocol agreed with the host on `ws`; 0, which no feature is at, when nothing says (never the minimum: that moves). */
export function socketProtocol(ws: WebSocket): number {
  try {
    return formatOf(ws.deserializeAttachment() as HostAttachment | null) ?? 0;
  } catch {
    return 0;
  }
}

/** Whether what `ws` holds is only what an older gateway agreed on: a new hello says what the host speaks, after which this is false. */
export function staleProtocol(ws: WebSocket): boolean {
  try {
    return typeof (ws.deserializeAttachment() as HostAttachment | null)?.hostProtocol !== "number";
  } catch {
    return false;
  }
}

/**
 * What the socket's own record says of the minimum. `usable`: the host speaks it (what an earlier build agreed on is at
 * most what the host speaks). `old`: it said less. `unknown`: welcomed, with nothing that proves either. `unsaid`: no hello yet.
 */
export function standing(ws: WebSocket): "usable" | "old" | "unknown" | "unsaid" {
  try {
    const a = ws.deserializeAttachment() as HostAttachment | null;
    if (!a) return "unsaid";
    const format = formatOf(a);
    if (format !== undefined && format >= CALVIN_PROTOCOL_MIN) return "usable";
    return format !== undefined && typeof a.hostProtocol === "number" ? "old" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * As the object wakes: the minimum `hello` checks, for sockets welcomed by an earlier build, which hibernate through
 * the deploy that raises it. An `old` host upgrades (4426). An `unknown` one is asked to say hello again and is judged
 * by that: it may be current, and 4426 would have it update for nothing.
 */
export function closeOldHosts(sockets: WebSocket[]): void {
  for (const ws of sockets) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    const is = standing(ws);
    if (is === "old") ws.close(UPGRADE_REQUIRED, "upgrade required");
    else if (is === "unknown") ws.close(HOST_AGAIN, "say hello again");
  }
}

/** False from a socket's hello until its welcome is sent. */
export function welcomed(ws: WebSocket): boolean {
  try {
    return (ws.deserializeAttachment() as HostAttachment | null)?.welcomed !== false;
  } catch {
    return true;
  }
}

export interface CiLinkDeps {
  /** The host's open socket, if any. */
  socket(): WebSocket | undefined;
  /** Test seam. */
  timeoutMs?: number;
  newId?: () => string;
}

type Pending = { resolve: (a: CiAnswer) => void; timer: ReturnType<typeof setTimeout> };

export class ComputerCiLink {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly d: CiLinkDeps) {}

  /** The welcomed host's agreed protocol; undefined when none is connected and welcomed. */
  hostProtocol(): number | undefined {
    const ws = this.d.socket();
    if (!ws || !welcomed(ws)) return undefined;
    return socketProtocol(ws);
  }

  /** Whether a host that takes the `ci-*` frames is connected. */
  speaksCi(): boolean {
    return (this.hostProtocol() ?? 0) >= CALVIN_CI_PROTOCOL;
  }

  /** Send `ci-marker`; false when no host at protocol 7 is connected. */
  marker(enabled: boolean): boolean {
    if (!this.speaksCi()) return false;
    return this.sendFrame({ t: "ci-marker", enabled });
  }

  /** One request to oc-ci on the host, settled with its answer. */
  ask(req: CiAsk): Promise<CiAnswer> {
    if (!this.speaksCi()) return Promise.resolve({ ok: false, code: "unavailable", error: "no host that takes CI jobs is connected" });
    const id = (this.d.newId ?? (() => crypto.randomUUID()))();
    return new Promise<CiAnswer>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, code: "timeout", error: "the host did not answer in time" });
      }, this.d.timeoutMs ?? CI_ASK_TIMEOUT_MS);
      this.pending.set(id, { resolve, timer });
      const frame = { ...req, id } as CalvinGatewayToHostCi;
      if (!this.sendFrame(frame)) this.settle(id, { ok: false, code: "unavailable", error: "the host is not connected" });
    });
  }

  /** The host's `ci-result`. One for an id no longer waited on is dropped. */
  answered(event: CalvinHostToGatewayCi): void {
    const { t: _t, id, ...answer } = event;
    this.settle(id, answer);
  }

  /** The host's socket closed: everything waiting on it is `unavailable`. */
  closed(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, { ok: false, code: "unavailable", error: "the host disconnected" });
  }

  private settle(id: string, answer: CiAnswer): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(answer);
  }

  private sendFrame(frame: CalvinGatewayToHost): boolean {
    const ws = this.d.socket();
    if (!ws) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }
}
