// The gateway ⇄ host frames under the names this machine's code uses (contracts/host/frames.ts). Not named protocol-…:
// it is in no hash, as a change to what only the gateway and the host say stops no runner.

export type {
  CiStatus9 as CiStatus,
  DrainState,
  GatewayToHost9 as GatewayToHost,
  HostToGateway9 as HostToGateway,
  JournalReport9 as JournalReport,
  Delta9 as HostDelta,
  ModelObserved9 as ModelObserved,
  ModelRoute9 as ModelRoute,
  ModelRoutes9 as ModelRoutes,
  OpenBlock9 as OpenBlock,
  PreviewConfig9 as PreviewConfig,
  PublishedBot9 as PublishedBot,
} from '../contracts/host/frames.js';
export { FEATURES_9 } from '../contracts/host/frames.js';

import type { SessionReport } from './protocol.js';
import type { GatewayToHost9 } from '../contracts/host/frames.js';
import type { SessionReport9 } from '../contracts/host/shapes.js';

/** A request of the gateway's own through a profile, and its answer: what the model proxy carries. */
export type ModelRequest = Omit<Extract<GatewayToHost9, { t: 'model-request' }>, 't'>;
export type ModelResponse = { id: string; status?: number; headers?: Record<string, string>; body?: string; error?: string };

/** A runner's report as the gateway gets it: where the fork is stays on the machine. */
export const gatewayReport = ({ forkPath: _, ...report }: SessionReport): SessionReport9 => report;
