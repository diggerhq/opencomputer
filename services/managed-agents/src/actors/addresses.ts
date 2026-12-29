// How one actor reaches another (spec 17): a typed stub by name. The only place a binding is read.
//
// Every Computer and Live is made beside the hosts (deployment-region.ts `besideHosts`).
// The hint counts when an object is first reached and is ignored ever after, so it is given on every call.
// The writer of a Slack thread is made in the city of its session's Computer and reached by id (thread-writer/claim.ts).
// A SessionLog is not hinted here: it belongs beside its Computer, and a Computer made before the hint
// is wherever it was first reached from.

import { besideHosts, besideHostsById, type Candidate, type HostRegionEnv } from "../deployment-region.js";
import { followingIn } from "../object-moved.js";
import type { SessionLogRpc } from "./session-log/contract.js";
import type { ComputerRpc } from "./computer/contract.js";
import type { LiveRpc, LiveUpgrade } from "./live/contract.js";
import type { OrgRpc } from "./org/contract.js";
import type { SlackRpc } from "./slack/contract.js";
import type { CiQueueRpc } from "./ci-queue/contract.js";
import type { ThreadWriterRpc } from "./thread-writer/contract.js";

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

/** For objects that hold no stream with a host; a Computer or a Live goes through `besideHosts`. */
const stub = <T>(objects: DurableObjectNamespace, name: string): T => objects.getByName(name) as unknown as T;

export const orgOf = (env: ActorEnv, org: string) => stub<OrgRpc>(env.ORGS, org);
/** A session's log, by the name every caller can derive; its stub follows a move (object-moved.ts). */
export const logOf = (env: ActorEnv, sessionId: string) => followingIn("log", env.SESSION_LOG, sessionId) as unknown as SessionLogRpc;
/** A machine's Computer. The organization's first machine is named by the organization's id (spec 34.1). */
export const computerOf = (env: ActorEnv, machine: string) => besideHosts(env.COMPUTERS, machine, env) as unknown as ComputerRpc;
export const slackOf = (env: ActorEnv, org: string) => stub<SlackRpc>(env.SLACK, org);
/** The writer of one Slack thread, by the id the organization's Slack object keeps for its session: no name reaches one. */
export const threadWriterOf = (env: ActorEnv, id: string) => besideHostsById(env.THREAD_WRITERS, id, env) as unknown as ThreadWriterRpc;
/** A thread writer that may be kept (`madeIn`): for thread-writer/claim.ts alone. */
export const newThreadWriter = (env: ActorEnv): Candidate => {
  const id = env.THREAD_WRITERS.newUniqueId().toString();
  return { id, city: () => threadWriterOf(env, id).city() };
};
/** The organization's CI queue; null where CI_QUEUE is not bound. */
export const ciQueueOf = (env: ActorEnv, org: string) => (env.CI_QUEUE ? stub<CiQueueRpc>(env.CI_QUEUE, org) : null);
/** The organization's Live, in the `opencomputer-live` script: its methods, and the socket upgrade (`LiveUpgrade`). */
export const liveOf = (env: ActorEnv, org: string) => {
  if (!env.LIVE) throw new Error("LIVE is not bound: this deployment has no opencomputer-live Worker");
  return besideHosts(env.LIVE, org, env) as unknown as LiveRpc & LiveUpgrade;
};
