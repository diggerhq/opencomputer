// How a runner is told of its session's model credential (work 097, design C2 and C4): every request goes through the
// host's model proxy (computer/modelproxy). The gateway names a profile the proxy loaded and the values of its variables
// (contracts/host/frames.ts); the host binds them to the session's runner at the proxy; the runner learns the profile's
// `harness` object and where to connect. protocol.ts re-exports everything here.
//
//   host → runner     `credentials.credentials.model` (RunnerModel, or RunnerRefused)
//
// Invariant: a variable's value travels gateway → host → proxy only: never to a runner, never into a log or telemetry.
// `key` names a credential without revealing it.

import type { HarnessName } from './protocol.js';

/** The model proxy's API socket where the host's SP_MODEL_SOCKET is unset. */
export const MODEL_SOCKET = '/run/oc-modelproxy/api.sock';

/** A profile as the proxy's hello lists it; the host forwards it unread. */
export interface ModelProfile {
  name: string;
  /** Names of the variables a bind must carry. */
  vars: string[];
  /** harness → what that harness's adapter needs (design C5). Opaque to the host and the gateway. */
  harness: Partial<Record<HarnessName, unknown>>;
}

/** What a runner knows of its session's route (design C4): never a variable. */
export interface RunnerModel {
  profile: string;
  key: string;
  /** The profile's `harness[h]` for the runner's own harness. */
  harness: unknown;
  maxModel?: string;
  /** Where the runner's model client connects: the host's SP_MODEL_SOCKET. */
  endpoint: { unixSocket: string };
  /** What it sends as its credential: the proxy's, from its hello. */
  placeholder: string;
}

/** Why a runner's session has no route it can run on, as the host words it (C3): the runner refuses its turns with it. */
export interface RunnerRefused {
  refused: string;
}
