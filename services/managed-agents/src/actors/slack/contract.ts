// The Slack actor's contract (tracks and threads, spec 36.6): its RPC methods and their values.
// Types only; nothing here runs.

import type { ThreadWriterBinder } from "../thread-writer/contract.js";
import type { Principal } from "../../auth/principal.js";
import type { BotCard } from "../../api-objects/bot.js";
import type { BotSlack } from "../../api-objects/bot-slack.js";
import type { LeftInSlack } from "./bot-apps.js";
import type { BotDelivered, BotDelivery } from "./bot-events.js";
import type { InstallOutcome, InstallReturn } from "./bot-install.js";
import type { Reply } from "../../durable/rpc-reply.js";
import type { CalvinPerson } from "../../host-protocol/person.js";
import type { SlackResult } from "../../slack-api/web-api.js";
import type { SlackModalReply } from "../computer/contract.js";
import type { SlackEcho } from "../org/contract.js";
import type { MessageProgress } from "../session-log/contract.js";

// ------------------------------------------------------------------ Slack (36.6)

/**
 * The edge's own times for a Slack event, epoch ms on the edge's clock, carried to `ack.done`: the request
 * received, and the workspace's organization known, with the layer that answered (team-orgs.ts; `router`: neither cache).
 * Telemetry only: nothing is decided by them.
 */
export interface EdgeStamps {
  receivedAt: number;
  lookedUpAt: number;
  lookup: "memory" | "colo" | "router";
}

export interface SlackGrant {
  teamId: string;
  teamName: string;
  botUserId: string;
  botToken: string;
  installerUserId: string;
}

/**
 * What Computer owes Slack about billing (Slack.billing): a refused session's paywall, by plan and
 * halt reason; the warning before the stop (`since`: when its run of warnings began; `sessionId`:
 * the thread to tell when the installer cannot be); the organization admitted again.
 */
export type BillingNotice =
  | { kind: "paywall"; sessionId: string; onPro: boolean; haltReason: string | null }
  | { kind: "warning"; reason: string; since: number | null; sessionId?: string }
  | { kind: "admitted" };

/** `shown`: posted now; `known`: already told, or nobody to tell; `missed`: Slack did not take it, so it may be owed again. */
export type BillingNoticeResult = "shown" | "known" | "missed";

export interface SlackRpc extends ThreadWriterBinder {
  /**
   * Deduplicated, queued; the edge acknowledges Slack after it. `unlinked`: an event for a workspace
   * this organization is not linked to (any more), nothing kept; the edge's remembered link was stale.
   */
  accept(e: { kind: "event" | "interaction"; id: string; body: unknown; edge?: EdgeStamps }): Promise<{ unlinked?: true }>;
  /** An interaction, answered while Slack waits: a modal's or its button's goes to Computer; any other is `accept`ed. */
  interact(id: string, interaction: unknown): Promise<SlackModalReply>;
  install(p: Principal, grant: SlackGrant): Promise<void>;
  unlink(p: Principal): Promise<void>;
  // Computer only: it reaches Slack through these and holds no token of its own.
  /** A Web API call made with the bot token; `{ ok: false, error: "not_linked" }` when there is none. */
  api(method: string, body: Record<string, unknown>): Promise<SlackResult>;
  /** A Slack person's principal, or null when Slack does not report them a member of the workspace. Throws when Slack could not be asked. */
  principal(slackUser: string): Promise<Principal | null>;
  /** A Slack person's display name, or their id when Slack does not say. */
  userName(slackUser: string): Promise<string>;
  /** The Slack user linked to member `usr_…` here, the reverse of `principal`'s link; undefined when none. */
  slackUserOf(member: string): Promise<string | undefined>;
  /** `installer`: who installed the app and the member they are, for Computer's model access (its rekey on install and unlink). */
  forHost(): Promise<{
    people: CalvinPerson[];
    slack: { botToken: string; botUserId: string; teamId: string; teamName?: string; installer?: { slackUser: string; member: string | null } } | null;
  }>;
  /** A thread's writer only: the token of the bot's own app and its user, or null while it is not in that workspace. */
  botAppToken(bot: string, team: string): Promise<{ token: string; user: string } | null>;
  /** Computer only, owed: a billing notice, told once (billing-notices.ts). */
  billing(n: BillingNotice): Promise<BillingNoticeResult>;
  /** Computer only, owed once a session: its messages cannot be delivered. Told in its thread; nothing where it has none. */
  held(sessionId: string): Promise<void>;
  /** Org only. Idempotent on `sessionId`. Null when another session has the thread under the brief. */
  announce(child: { sessionId: string; parent: string; brief: string }): Promise<{ threadKey: string | null }>;
  /** Org only, owed once a deleted session, in Slack or not: its thread's writer is erased, and none is claimed for it later. */
  sessionGone(sessionId: string): Promise<void>;
  /** Org only, the echo of an occurrence (spec 40.6). */
  notify(e: SlackEcho): Promise<void>;
  /** SessionLog only, owed: what became of messages sent to the session, in order; 👀 goes on and off them. */
  progress(sessionId: string, said: MessageProgress[]): Promise<void>;
  /** post_thread. */
  post(p: Principal, threadKey: string, text: string): Promise<Reply<{ ts: string }>>;
  /** post_thread to a channel: a new top-level message, for the session's person. */
  postChannel(p: Principal, channelId: string, text: string): Promise<Reply<{ ts: string }>>;

  // The install's edges, moved from Computer with the install (the edge's Slack routes call them).
  /** A nonce for the install's OAuth state, bound to the person starting it; ten minutes. */
  startInstall(p: Principal, nonce: string): Promise<void>;
  /** Spends an install nonce, once: the subject that started it. */
  consumeInstall(nonce: string): Promise<{ ok: true; subject: string } | { ok: false; reason: "invalid_state" | "state_expired" }>;
  /** Unlinks when Slack says the bot token is dead (asked with the token itself). Whether it did. */
  unlinkRevoked(teamId: string): Promise<{ unlinked: boolean }>;
  /** Someone in this workspace tried to link it to another organization: they and the installer are told. */
  joinRequest(teamId: string, requesterUserId: string): Promise<{ installerNotified: boolean }>;
  // A published bot's own Slack app (bot-apps.ts). Who may ask is Org's to say (`botForOwnApp`), before these.
  botApp(p: Principal, bot: string, link: boolean): Promise<BotSlack>;
  /** Of these bots those that are in Slack, by id, as their cards say it. */
  botsInSlack(p: Principal, bots: string[]): Promise<Record<string, NonNullable<BotCard["slack"]>>>;
  /** `made`: Slack was asked now; otherwise the attempt that is there answers. */
  startBotApp(p: Principal, ask: { bot: string; name: string; configurationToken: string; retryKey?: string }): Promise<Reply<{ slack: BotSlack; made: boolean }>>;
  /** Out of Slack too. `slack_unavailable`: Slack may do it later, and it is still there. `left`: Slack will not, and it is forgotten here. */
  dropBotApp(p: Principal, bot: string): Promise<Reply<{ left?: LeftInSlack }>>;
  /** Org only, owed: the bot asks its owner for something. Told once, in the bot's direct message with them; nothing where its app or the owner is not in Slack. */
  askOwner(p: Principal, ask: { bot: string; owner: string; needId: string; what: string }): Promise<void>;
  /** Slack's Allow page came back to the bot's owner, by a link that had seen `returns` of them. */
  installBotApp(p: Principal, attempt: string, returns: number, back: InstallReturn): Promise<InstallOutcome>;
  /** What Slack sent to the attempt's address, not verified yet: the app's signing secret does not leave this object. Safe to repeat. */
  hearBotApp(attempt: string, d: BotDelivery): Promise<BotDelivered>;
  // The team router: the Slack object named `slack-team:<teamId>` holds which organization a workspace links to.
  claimTeam(teamId: string, org: string): Promise<{ ok: true } | { ok: false; holder: string }>;
  teamOrg(): Promise<string | null>;
  releaseTeam(org: string): Promise<void>;
}
