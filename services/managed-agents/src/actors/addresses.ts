// How one actor reaches another (spec 17): a typed stub by name. The only place a binding is read.
//
// An organization's Computer and Live are made beside the hosts (deployment-region.ts `hostPlacement`).
// The hint counts when an object is first reached and is ignored ever after, so it is given on every call.
// So is the writer of a Slack thread. A SessionLog is not hinted here: it belongs beside its Computer, and a Computer made before the hint
// is wherever it was first reached from.

import { hostPlacement, type HostRegionEnv } from "../deployment-region.js";
import type { SessionLogRpc } from "./session-log/contract.js";
import type { ComputerRpc } from "./computer/contract.js";
import type { LiveRpc, LiveUpgrade } from "./live/contract.js";
import type { OrgRpc } from "./org/contract.js";
import type { SlackRpc } from "./slack/contract.js";
import type { CiQueueRpc } from "./ci-queue/contract.js";
import { threadWriterName, type SlackThread, type ThreadWriterRpc } from "./thread-writer/contract.js";

export interface ActorEnv extends HostRegionEnv {
  /** Bound in every deployment that runs the actors (wrangler.jsonc, wrangler.production.jsonc). */
  ORGS: DurableObjectNamespace;
  SESSION_LOG: DurableObjectNamespace;
  /** One ComputerDurableObject per organization, plus `computer-slack-team:<teamId>` link objects. */
  COMPUTERS: DurableObjectNamespace;
  SLACK: DurableObjectNamespace;
  /**
   * The `opencomputer-live` script's class, bound by `script_name` (spec 36.4). Only where that Worker is
   * deployed (wrangler.production.jsonc); `liveOf` is the one place its absence is an error.
   */
  LIVE?: DurableObjectNamespace;
  /** One ThreadWriterDurableObject per Slack thread (design 029 3.5). */
  THREAD_WRITERS: DurableObjectNamespace;
  /** Work 168: one CiQueueDurableObject per organization. Absent where CI runners are not deployed. */
  CI_QUEUE?: DurableObjectNamespace;
}

const stub = <T>(namespace: DurableObjectNamespace, name: string, placement?: DurableObjectNamespaceGetDurableObjectOptions): T =>
  (placement ? namespace.getByName(name, placement) : namespace.getByName(name)) as unknown as T;

export const orgOf = (env: ActorEnv, org: string) => stub<OrgRpc>(env.ORGS, org);
export const logOf = (env: ActorEnv, sessionId: string) => stub<SessionLogRpc>(env.SESSION_LOG, sessionId);
/** A machine's Computer. The organization's first machine is named by the organization's id (spec 34.1). */
export const computerOf = (env: ActorEnv, machine: string) => stub<ComputerRpc>(env.COMPUTERS, machine, hostPlacement(env));
export const slackOf = (env: ActorEnv, org: string) => stub<SlackRpc>(env.SLACK, org);
/** The writer of one Slack thread. Beside the hosts, wherever the organization's Computer is: it sits next to Slack either way. */
export const threadWriterOf = (env: ActorEnv, org: string, thread: SlackThread) =>
  stub<ThreadWriterRpc>(env.THREAD_WRITERS, threadWriterName(org, thread), hostPlacement(env));
/** The organization's CI queue; null where CI_QUEUE is not bound. */
export const ciQueueOf = (env: ActorEnv, org: string) => (env.CI_QUEUE ? stub<CiQueueRpc>(env.CI_QUEUE, org) : null);
/** The organization's Live, in the `opencomputer-live` script: its methods, and the socket upgrade (`LiveUpgrade`). */
export const liveOf = (env: ActorEnv, org: string) => {
  if (!env.LIVE) throw new Error("LIVE is not bound: this deployment has no opencomputer-live Worker");
  return stub<LiveRpc & LiveUpgrade>(env.LIVE, org, hostPlacement(env));
};
