// What the API side of the host (api-host.ts) is given by host/main.ts, and
// the seams its tests use. Types only.

import type { SessionSecret, SessionSpec, SessionStatus } from '../protocol.js';
import type { HostToGateway, ModelRoute, PublishedBot } from '../gateway-protocol.js';
import type { Telemetry } from '../telemetry/emitter.js';
import type { ApiMeter } from './api-meter.js';
import type { WireHooks, WireLinkLike } from './api-relay.js';
import type { Dial } from './remote-port.js';
import type { SandboxPlace } from './sandbox/scripts.js';
import type { HostSessionWriter, HostWriterOptions, scanJournals } from './session-writer.js';

export interface StartOptions {
  /** The session's newest set, asked for in the moment it is sent (secret-sets.ts): it can change while the start waits. */
  secrets?(): SessionSecret[] | undefined;
  model?: ModelRoute;
  /** The published bot it runs as; absent: a person. */
  bot?: PublishedBot;
}

export type HostWriter = Pick<HostSessionWriter, 'sessionId' | 'call' | 'subscribe' | 'handOff'>;

export interface ApiHostDeps {
  /** HOST_DATA: journals go in `<dataDir>/journals`. */
  dataDir: string;
  /** The host's own state (0700): the DO's acks and the key of the runners' tokens, kept across reboots. */
  stateDir: string;
  runnersDir?: string;
  /** Send to the gateway; false while the link is not open. */
  send(m: HostToGateway): boolean;
  /** The gateway socket's unwritten bytes (gateway-link.ts `buffered`). */
  buffered?(): number;
  /** Stop runner `runnerId` now (its session's epoch moved on): interrupt it, tell it to exit within 8 s, kill it after 10 s. */
  retire?(runnerId: string): Promise<unknown>;
  /** Stop the runners the host has for the session that the API side does not hold as its writer, but `skip`: the ids retired, once they are gone. */
  retireSession?(sessionId: string, skip: Set<string>): Promise<string[]>;
  /** Stop the session's sandbox if it runs (a podman host): the last resort when an unknown writer keeps its journal locked. */
  stopSandbox?(spec: SessionSpec): Promise<boolean>;
  /** Start the session's runner (or find it running), then deliver `msg`; resolves with its status. */
  start(spec: SessionSpec, o: StartOptions): Promise<SessionStatus | undefined>;
  /**
   * A call is about to reach runner `runnerId` without a delivery (the session API, opc): bind it as `deliver` would, so a runner
   * found after a restart of the host and the model proxy gets its credential again (model-access.ts `called`); settles once bound.
   */
  routed?(runnerId: string): Promise<unknown>;
  /** The fork of the session's runner, if it reported one. */
  forkPath?(spec: SessionSpec): string | undefined;
  /** Present where sessions run in containers (work 103): the session's sandbox, undefined when it has none yet. Its terminal and files are reached only there. */
  sandbox?(spec: SessionSpec): Promise<SandboxPlace | undefined>;
  /** Serve the relay's local socket (api-wire.ts); absent: no relay on this host. */
  wire?(hooks: WireHooks): Promise<WireLinkLike>;
  /** The host's emitter: the API side's telemetry (api-meter.ts: the relay's frames, the mirror's turns, adoptions, api.sample). */
  telemetry?: Telemetry;
  meter?: ApiMeter;
  // Seams for tests.
  openHostWriter?(o: HostWriterOptions): Promise<HostWriter>;
  dial?: Dial;
  scan?: typeof scanJournals;
  flushMs?: number;
  now?: () => number;
  /** How long an adoption waits for the journal's lock (10 s). */
  lockWaitMs?: number;
  /** A frame held this long (and every this long after) asks the gateway for the `epoch` frame (10 s). */
  holdAskMs?: number;
}
