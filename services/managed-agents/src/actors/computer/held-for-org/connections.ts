// Connections granted to the computer from Slack (work
// 080, step 3). A session asks with request_connection; the gateway posts a
// button in its thread. Whoever clicks it sees, in a private modal, only
// their own connections for that service (through their `!link` to the
// dashboard), and grants one to this thread or to all their threads. The
// grant is checked again on submit: nobody grants a connection they do not
// own, so the button carries no authority and forwarding it gives nothing.
// Only people who can drive the session may click it (work 112, as for a
// secret): anyone else in the thread is refused, privately, on click and on
// submit. Grants for everyone are an admin's, from the dashboard or the CLI.
//
// Slack-native (Mohamed, 2026-12-17): a person needs no OpenComputer account.
// With nothing to grant, the modal's Connect link runs the service's OAuth
// straight away; the connection is owned by their Slack user (`slackOwner`)
// and granted when the provider confirms it. Once they `!link`, the
// connections their Slack user owns move to their dashboard user (`adopt`).
//
// The button may carry a connector's id (design 032) instead of a service. A
// connector is connected and its tools approved in the app, so somebody with
// nothing to grant is sent there; and only the session's owner grants one, as
// in the app (app-connections.ts, which says how such a grant is named).

import { plainName } from "../../../../../../computer/contracts/plain-name.js";
import { isConnectorId, serviceName } from "../../../connections/service-name.js";
import { isSessionId } from "../../../ids/session-ids.js";
import { base64url } from "../../../encoding/base64url.js";
import { noReplyGitEmail } from "../../../host-protocol/person.js";
import { LOOKUP_FAILED_TEXT } from "../../../slack-api/threads.js";
import type { SlackResult } from "../../../slack-api/web-api.js";
import type { ComputerGrantScope, OwnComputerConnection } from "../../../protocol.js";
import { type ConnectionLink, type ConnectionLinks, slackOwner } from "./connection-links.js";

export const CONNECTION_VIEW = "computer_connection";
// GitHub is not here: the computer uses the organization's GitHub App.
export const CONNECTION_SERVICES = ["linear", "gmail", "calendar", "drive", "sheets"] as const;
const PREFIX = "cn:";
/** `!connections`' Revoke buttons; the grant is in the button's value. */
export const REVOKE_PREFIX = "cx:";

/** Ephemeral or modal error: the clicker cannot drive the session that asked. */
export const driversOnlyText = (name: string) => `Only people who can drive this session can grant it ${name}. Ask its owner to share it with you first.`;
export const ownerOnlyText = (name: string) => `Only the owner of this session can give it ${name}.`;
export const PUBLISHED_BOT_TEXT = "This thread is a published bot's. What it can use is changed on the bot, not in a thread.";

export interface ConnectionRequest {
  service: string;
  reason: string;
}

/** One of the clicker's own connections that can be granted for the service. */
export interface GrantableConnection {
  id: string;
  label: string;
  displayName?: string;
}

export type GrantScope = "session" | "user";

interface Session {
  key: string;
  ownerId: string;
  channelId: string;
  threadTs: string;
}

export interface ConnectionDeps {
  slack: (method: string, body: Record<string, unknown>) => Promise<SlackResult>;
  session: (key: string) => Session | undefined;
  /** Whether the Slack user can drive (instruct) the session: its owner or a driver. May throw when Slack cannot be asked. */
  instructs: (sessionKey: string, slackUserId: string) => Promise<boolean>;
  /** Whether the session is a published bot's, whose connections are changed only on the bot (design 031 3.2). May throw. */
  publishedBot: (sessionKey: string) => Promise<boolean>;
  /** The dashboard user a Slack user linked with `!link`. */
  linkOfSlack: (slackUserId: string) => string | undefined;
  /** A connector's name; null when there is no such connector. */
  connectorName: (id: string) => Promise<string | null>;
  grantable: (dashboardUserId: string, service: string) => Promise<GrantableConnection[]>;
  /** Grants a connection the dashboard user owns; throws when they do not, or it cannot be granted. */
  grant: (input: { connectionId: string; ownerUserId: string; scope: GrantScope; subject: string; grantedBy: string }) => Promise<void>;
  wake: (session: Session, userId: string, text: string, ts: string) => Promise<void>;
  /** https://app.opencomputer.dev */
  origin: () => string;
  /** One-time Connect links, for a clicker with nothing to grant yet. */
  links: Pick<ConnectionLinks, "mint" | "claim" | "spend" | "claimForSlack" | "pend" | "takeByConnection">;
  /** Where a link connects with no sign-in: the public route that starts the service's OAuth. */
  connectUrl: (token: string) => string;
  /** The Slack user's email, when the computer knows it, to tell whether a dashboard user is the same person. */
  slackEmail: (slackUserId: string) => string | undefined;
  threadUrl: (session: Session) => string | undefined;
  /** The owners' connections the computer can use, with their grants. */
  owned: (ownerUserIds: string[]) => Promise<OwnComputerConnection[]>;
  /** The names a thread's grant may be stored under, its runner key first: a revoke deletes them in this order (durable-object.ts). */
  threadNames: (subject: string) => string[];
  /** Revokes one grant of a connection one of the owners owns; how many were revoked. */
  revoke: (input: { connectionId: string; ownerUserIds: string[]; scope: ComputerGrantScope; subject: string }) => Promise<number>;
  /** Moves every connection one owner has to another (a Slack user's to their dashboard user); how many moved. */
  move: (fromOwnerUserId: string, toOwnerUserId: string) => Promise<number>;
}

/** What the Connect page shows for a link (work 080, step 3). */
export interface LinkView {
  service: string;
  name: string;
  requestedBy: string;
  threadUrl?: string;
  /** "user" only when the dashboard user is the Slack user who clicked. */
  scopes: GrantScope[];
  connections: GrantableConnection[];
}

export type LinkResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

/** What a Slack-native connect needs to start the service's OAuth. */
export interface SlackConnect {
  service: string;
  /** The service's name, for the page: "Gmail". */
  name: string;
  /** `slackOwner` of the Slack user who clicked: the connection's owner. */
  ownerUserId: string;
}

/** One of a Slack user's own connections, and which of their identities owns it. */
type OwnConnection = GrantableConnection & { ownerUserId: string };

/** What the button carries: the session, and the service or the connector's id. */
interface ButtonData {
  k: string;
  s: string;
}

/** Where the modal was opened from. */
interface ModalData extends ButtonData {
  ch?: string;
  th?: string;
  rq?: string;
}

export const connectionButtonId = (d: ButtonData) => `${PREFIX}${base64url.encode(JSON.stringify(d))}`;

export function decodeConnectionButtonId(actionId: string): ButtonData | null {
  if (!actionId.startsWith(PREFIX)) return null;
  try {
    const d = JSON.parse(base64url.text(actionId.slice(PREFIX.length)) ?? "null") as ButtonData | null;
    return typeof d?.k === "string" && isGrantable(d.s) ? { k: d.k, s: d.s } : null;
  } catch {
    return null;
  }
}

export const isService = (s: unknown): s is string => typeof s === "string" && (CONNECTION_SERVICES as readonly string[]).includes(s);

const isGrantable = (s: unknown): s is string => isService(s) || (typeof s === "string" && isConnectorId(s));

type Block = Record<string, unknown>;
const text = (t: string) => ({ type: "mrkdwn", text: t });
const plain = (t: string) => ({ type: "plain_text", text: t.slice(0, 75) });
/** The agent's reason, as text: no mentions, links or channel pings of its own on the bot's card. */
const escapeMrkdwn = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function requestBlocks(d: ButtonData, name: string, reason: string): Block[] {
  return [
    { type: "section", text: text(`:link: *This session asks to use ${escapeMrkdwn(name)}*\n${escapeMrkdwn(reason.slice(0, 500))}`) },
    { type: "actions", elements: [{ type: "button", text: plain(`Grant ${name}`), action_id: connectionButtonId(d), value: d.s, style: "primary" }] },
    { type: "context", elements: [text("Opens a private form listing your own connections. Nothing is granted until you choose.")] },
  ];
}

function infoModal(title: string, body: string, links: { label: string; url: string }[] = []): Record<string, unknown> {
  return {
    type: "modal",
    title: plain(title.slice(0, 24)),
    close: plain("Close"),
    blocks: [
      { type: "section", text: text(body) },
      ...(links.length
        ? [{ type: "actions", elements: links.map((l, i) => ({ type: "button", text: plain(l.label), url: l.url, ...(i === 0 ? { style: "primary" } : {}) })) }]
        : []),
    ],
  };
}

export function grantModal(meta: ModalData, name: string, connections: GrantableConnection[], otherOwner?: string): Record<string, unknown> {
  const conns = connections.map((c) => ({
    value: c.id,
    text: plain(c.label),
    ...(c.displayName ? { description: plain(c.displayName) } : {}),
  }));
  const scopes = [
    { value: "session", text: "This thread", description: "Only this session" },
    { value: "user", text: "All my threads", description: otherOwner ? `Your sessions (not this one: it is <@${otherOwner}>'s)` : "Every session you start, until you revoke it" },
  ].map((o) => ({ value: o.value, text: plain(o.text), description: text(o.description) }));
  return {
    type: "modal",
    callback_id: CONNECTION_VIEW,
    private_metadata: JSON.stringify(meta),
    title: plain(`Grant ${name}`.slice(0, 24)),
    submit: plain("Grant"),
    close: plain("Cancel"),
    blocks: [
      { type: "input", block_id: "conn", label: plain("Connection"), element: { type: "radio_buttons", action_id: "v", options: conns, initial_option: conns[0] } },
      { type: "input", block_id: "scope", label: plain("For"), element: { type: "radio_buttons", action_id: "v", options: scopes, initial_option: scopes[0] } },
      { type: "context", elements: [text(`The computer calls the service as you, for the sessions you choose. Revoke it any time${isConnectorId(meta.s) ? " on the Connections page" : ""}.`)] },
    ],
  };
}

interface SubmittedView {
  private_metadata?: string;
  state?: { values?: Record<string, Record<string, { selected_option?: { value?: string } | null }>> };
}

export interface OpenContext {
  userId: string;
  channelId?: string;
  threadTs?: string;
  messageTs?: string;
}

export class ComputerConnections {
  constructor(private readonly deps: ConnectionDeps) {}

  /** A session's request_connection: a button in its thread, for whoever is there. */
  async request(sessionKey: string, req: ConnectionRequest): Promise<void> {
    const session = this.deps.session(sessionKey);
    if (!session) throw new Error(`unknown session ${sessionKey}`);
    // The runner asks the bot's owner instead (design 031 5); this is for one that did not.
    if (await this.deps.publishedBot(session.key)) throw new Error(PUBLISHED_BOT_TEXT);
    const name = isGrantable(req.service) ? await this.nameOf(req.service) : null;
    if (name === null) throw new Error(`unknown service ${String(req.service)}: use one of ${CONNECTION_SERVICES.join(", ")}`);
    const reason = typeof req.reason === "string" ? req.reason : "";
    const r = await this.deps.slack("chat.postMessage", {
      channel: session.channelId,
      thread_ts: session.threadTs,
      text: `This session asks to use ${escapeMrkdwn(name)}: ${escapeMrkdwn(reason.slice(0, 500))}`,
      blocks: requestBlocks({ k: session.key, s: req.service }, name, reason),
    });
    if (!r.ok) throw new Error(`Slack post failed: ${r.error ?? "unknown_error"}`);
  }

  /** A click on "Grant …": the clicker's own connections, or how to get one (the trigger expires in 3 s). */
  async open(actionId: string, triggerId: string, ctx: OpenContext): Promise<void> {
    const d = decodeConnectionButtonId(actionId);
    if (!d) return;
    const session = this.deps.session(d.k);
    const connector = isConnectorId(d.s);
    const name = await this.nameOf(d.s);
    if (session && name !== null) {
      const refusal = await this.refusal(session, ctx.userId, d.s, name);
      if (refusal) return this.ephemeral(ctx, session, refusal);
    }
    let view: Record<string, unknown>;
    const connections = session && name !== null ? await this.own(ctx.userId, d.s) : [];
    if (!session) {
      view = infoModal("Session ended", "That session has ended; nothing to grant.");
    } else if (name === null) {
      view = infoModal("Connector removed", "Your organization no longer has that connector; nothing to grant.");
    } else if (connections.length) {
      const meta: ModalData = {
        ...d,
        ...(ctx.channelId ? { ch: ctx.channelId } : {}),
        th: session.threadTs,
        ...(ctx.messageTs ? { rq: ctx.messageTs } : {}),
      };
      view = grantModal(meta, name, connections, session.ownerId !== ctx.userId ? session.ownerId : undefined);
    } else if (connector) {
      const first = this.deps.linkOfSlack(ctx.userId) === undefined ? "Link your OpenComputer account by sending `!link`, then connect" : "Connect";
      view = infoModal(
        `Connect ${name}`,
        `You have no connection to ${escapeMrkdwn(name)} with approved tools. ${first} it on the Connections page, approve its tools, and click the button in the thread again.`,
        [{ label: "Open Connections", url: `${this.deps.origin()}/managed-agents/connections` }],
      );
    } else {
      // Nothing to grant yet: a link only this clicker sees. It connects
      // the service as their Slack user, with no sign-in, and grants it;
      // or, signed in, grants one of their dashboard connections.
      const token = await this.deps.links.mint({
        slackUserId: ctx.userId,
        sessionKey: session.key,
        service: d.s,
        ...(ctx.channelId ? { channelId: ctx.channelId } : {}),
        ...(ctx.messageTs ? { requestTs: ctx.messageTs } : {}),
      });
      view = infoModal(
        `Connect ${name}`,
        `Connect your ${name}; it is tied to your Slack account and the thread continues once it is connected. The link is yours alone and works once, for 30 minutes.`,
        [
          { label: `Connect ${name}`, url: this.deps.connectUrl(token) },
          { label: "Use an OpenComputer connection", url: `${this.deps.origin()}/computer/connect?link=${encodeURIComponent(token)}` },
        ],
      );
    }
    const r = await this.deps.slack("views.open", { trigger_id: triggerId, view });
    if (!r.ok) console.error("connection_modal_failed", { error: r.error });
  }

  /** The grant modal was submitted: check and store; `after` updates the thread and wakes the session. */
  async submit(view: SubmittedView, userId: string): Promise<{ errors?: Record<string, string>; after?: () => Promise<void> }> {
    let meta: ModalData;
    try {
      meta = JSON.parse(view.private_metadata ?? "") as ModalData;
    } catch {
      return { errors: { conn: "This form is out of date; click the button again." } };
    }
    if (typeof meta?.k !== "string" || !isGrantable(meta.s)) return { errors: { conn: "This form is out of date; click the button again." } };
    const values = view.state?.values ?? {};
    const connectionId = values.conn?.v?.selected_option?.value ?? "";
    const scope = values.scope?.v?.selected_option?.value;
    if (!connectionId) return { errors: { conn: "Choose a connection." } };
    if (scope !== "session" && scope !== "user") return { errors: { scope: "Choose who it is for." } };
    const session = this.deps.session(meta.k);
    if (!session) return { errors: { conn: "This session has ended." } };
    const name = await this.nameOf(meta.s);
    if (name === null) return { errors: { conn: "Your organization no longer has that connector." } };
    const refusal = await this.refusal(session, userId, meta.s, name);
    if (refusal) return { errors: { conn: refusal } };
    // The owner check: own lists only this person's own connections.
    const connection = (await this.own(userId, meta.s)).find((c) => c.id === connectionId);
    if (!connection) return { errors: { conn: "That connection is not yours, or can no longer be granted." } };
    const [thread, person] = isConnectorId(meta.s)
      ? [this.deps.threadNames(session.key).find(isSessionId) ?? session.key, connection.ownerUserId]
      : [session.key, userId];
    try {
      await this.deps.grant({ connectionId, ownerUserId: connection.ownerUserId, scope, subject: scope === "session" ? thread : person, grantedBy: person });
    } catch (error) {
      return { errors: { conn: error instanceof Error ? error.message : "Could not grant it." } };
    }
    console.log("computer_connection_granted", { service: meta.s, scope, by: userId, session: session.key });
    return { after: () => this.finish(session, { channelId: meta.ch, requestTs: meta.rq, service: meta.s }, name, userId, scope, connection.label) };
  }

  /** The Connect page opened a link: what to show, and the link is now this dashboard user's. */
  async linkView(token: string, dashboardUserId: string, email: string | undefined): Promise<LinkResult<LinkView>> {
    const found = await this.deps.links.claim(token, dashboardUserId);
    if (!found.ok) return linkError(found.reason);
    const { link } = found;
    const session = this.deps.session(link.sessionKey);
    if (!session) return { ok: false, status: 410, error: "That session has ended." };
    const threadUrl = this.deps.threadUrl(session);
    return {
      ok: true,
      value: {
        service: link.service,
        name: serviceName(link.service),
        requestedBy: link.slackUserId,
        ...(threadUrl ? { threadUrl } : {}),
        scopes: this.samePerson(link, dashboardUserId, email) ? ["session", "user"] : ["session"],
        connections: await this.deps.grantable(dashboardUserId, link.service),
      },
    };
  }

  /** The Connect page grants: one of the dashboard user's own connections, for the Slack user who clicked. */
  async linkGrant(
    token: string,
    dashboardUserId: string,
    email: string | undefined,
    connectionId: string,
    scope: GrantScope,
  ): Promise<LinkResult<{ after: () => Promise<void> }>> {
    const found = await this.deps.links.claim(token, dashboardUserId);
    if (!found.ok) return linkError(found.reason);
    const { link } = found;
    const session = this.deps.session(link.sessionKey);
    if (!session) return { ok: false, status: 410, error: "That session has ended." };
    const name = serviceName(link.service);
    const refusal = await this.driverRefusal(session.key, link.slackUserId, name);
    if (refusal) return { ok: false, status: 403, error: refusal };
    if (scope !== "session" && !(scope === "user" && this.samePerson(link, dashboardUserId, email))) {
      return { ok: false, status: 403, error: "Only the person who clicked Grant can grant it to all their threads; grant it to this thread." };
    }
    const connection = (await this.deps.grantable(dashboardUserId, link.service)).find((c) => c.id === connectionId);
    if (!connection) return { ok: false, status: 404, error: "That connection is not yours, or can no longer be granted." };
    // Spent before granting, so a double submit grants once.
    if (!(await this.deps.links.spend(token, dashboardUserId)).ok) return linkError("unknown");
    try {
      await this.deps.grant({
        connectionId,
        ownerUserId: dashboardUserId,
        scope,
        subject: scope === "session" ? session.key : link.slackUserId,
        grantedBy: link.slackUserId,
      });
    } catch (error) {
      return { ok: false, status: 409, error: error instanceof Error ? error.message : "Could not grant it." };
    }
    console.log("computer_connection_granted", { service: link.service, scope, by: link.slackUserId, session: session.key, via: "link" });
    return { ok: true, value: { after: () => this.finish(session, link, name, link.slackUserId, scope, connection.label) } };
  }

  /** A Connect link opened to connect from Slack: claimed for the Slack user who clicked, who must still drive the session. */
  async slackConnectStart(token: string): Promise<LinkResult<SlackConnect>> {
    const found = await this.deps.links.claimForSlack(token);
    if (!found.ok) return linkError(found.reason);
    const { link } = found;
    const session = this.deps.session(link.sessionKey);
    if (!session) return { ok: false, status: 410, error: "That session has ended." };
    const refusal = await this.driverRefusal(session.key, link.slackUserId, serviceName(link.service));
    if (refusal) return { ok: false, status: 403, error: refusal };
    return { ok: true, value: { service: link.service, name: serviceName(link.service), ownerUserId: slackOwner(link.slackUserId) } };
  }

  /** The connection a Slack-native connect started: the provider's confirmation grants it. */
  async slackConnectPending(token: string, connectionId: string): Promise<void> {
    await this.deps.links.pend(token, connectionId);
  }

  /**
   * The provider confirmed a connection. For each Connect link that started it, grant it: to all
   * the clicker's threads when the session is theirs, else to that thread. Undefined when none did.
   */
  async slackConnected(connectionId: string): Promise<{ after: () => Promise<void> } | undefined> {
    const followups: Array<() => Promise<void>> = [];
    const granted = new Set<string>();
    for (const link of this.deps.links.takeByConnection(connectionId)) {
      const session = this.deps.session(link.sessionKey);
      if (!session) continue;
      const ownerUserId = slackOwner(link.slackUserId);
      const connection = (await this.deps.grantable(ownerUserId, link.service)).find((c) => c.id === connectionId);
      if (!connection || (await this.driverRefusal(session.key, link.slackUserId, serviceName(link.service)))) continue;
      const scope: GrantScope = session.ownerId === link.slackUserId ? "user" : "session";
      await this.deps.grant({
        connectionId,
        ownerUserId,
        scope,
        subject: scope === "session" ? session.key : link.slackUserId,
        grantedBy: link.slackUserId,
      });
      console.log("computer_connection_granted", { service: link.service, scope, by: link.slackUserId, session: session.key, via: "slack" });
      granted.add(link.slackUserId);
      followups.push(() => this.finish(session, link, serviceName(link.service), link.slackUserId, scope, connection.label));
    }
    // Granted as the Slack user's; a linked one's moves to their dashboard user now.
    for (const slackUserId of granted) await this.adopt(slackUserId);
    if (followups.length === 0) return undefined;
    return { after: async () => void (await Promise.all(followups.map((f) => f()))) };
  }

  /** A Slack user's own connections for a service: their Slack user's, then their `!link`ed dashboard user's. */
  /** `!connections`: the person's own connections and where each is granted, shown only to them. */
  async list(ctx: OpenContext): Promise<void> {
    const r = await this.deps.slack("chat.postEphemeral", {
      channel: ctx.channelId ?? ctx.userId,
      user: ctx.userId,
      ...(ctx.threadTs ? { thread_ts: ctx.threadTs } : {}),
      text: "Your connections",
      blocks: await this.listBlocks(ctx.userId),
    });
    if (!r.ok) console.error("connection_list_failed", { error: r.error });
  }

  /**
   * A Revoke click on `!connections`: checked again against who clicked, so a
   * forwarded button revokes nothing. The list, redrawn, replaces the message.
   */
  async revoke(value: string, userId: string): Promise<{ text: string; blocks: Block[] }> {
    const d = decodeRevoke(value);
    let revoked = 0;
    if (d) {
      const ownerUserIds = this.owners(userId);
      for (const subject of d.sc === "session" ? this.deps.threadNames(d.su) : [d.su]) {
        revoked += await this.deps.revoke({ connectionId: d.c, ownerUserIds, scope: d.sc, subject });
      }
    }
    const note = revoked ? "Revoked. The computer can no longer use it there." : "Nothing to revoke: that grant is gone, or the connection is not yours.";
    return { text: note, blocks: [{ type: "context", elements: [text(note)] }, ...(await this.listBlocks(userId))] };
  }

  private async listBlocks(userId: string): Promise<Block[]> {
    await this.adopt(userId);
    const owned = await this.deps.owned(this.owners(userId));
    if (!owned.length) {
      return [{ type: "section", text: text("You have no connections the computer can use. When a thread asks for one, click Grant on its request to connect it.") }];
    }
    const blocks: Block[] = [{ type: "section", text: text("*Your connections*, and where the computer may use them:") }];
    for (const c of owned) {
      const who = c.displayName && c.displayName !== c.label ? ` (${escapeMrkdwn(c.displayName)})` : "";
      blocks.push({ type: "section", text: text(`*${serviceName(c.service)}* \`${escapeMrkdwn(c.label)}\`${who}`) });
      if (!c.grants.length) blocks.push({ type: "context", elements: [text("Not granted anywhere.")] });
      // A thread granted under both its names is one line, and its Revoke takes both.
      const listed = new Set<string>();
      for (const g of c.grants) {
        if (g.scope === "session") {
          const thread = this.deps.threadNames(g.subject)[0]!;
          if (listed.has(thread)) continue;
          listed.add(thread);
        }
        // Slack allows 50 blocks; the last says how to see the rest.
        if (blocks.length >= 48) {
          blocks.push({ type: "context", elements: [text("More grants than fit here: the Computer page on the dashboard lists them all.")] });
          return blocks;
        }
        blocks.push({
          type: "section",
          text: text(`• ${this.where(g, userId)}`),
          // A bot's grants are changed on the bot.
          ...(g.scope === "bot"
            ? {}
            : {
                accessory: {
                  type: "button",
                  action_id: `${REVOKE_PREFIX}${blocks.length}`,
                  text: plain("Revoke"),
                  style: "danger",
                  value: JSON.stringify({ c: c.connectionId, sc: g.scope, su: g.subject }),
                },
              }),
        });
      }
    }
    return blocks;
  }

  private where(g: { scope: ComputerGrantScope; subject: string }, userId: string): string {
    if (g.scope === "everyone") return "Everyone on the computer";
    if (g.scope === "bot") return "A published bot";
    if (g.scope === "user") return g.subject === userId ? "All your threads" : `<@${g.subject}>'s threads`;
    const session = this.deps.session(this.deps.threadNames(g.subject)[0]!);
    const url = session ? this.deps.threadUrl(session) : undefined;
    return url ? `<${url}|A thread>` : session ? "A thread" : "A thread that has ended";
  }

  /**
   * Once a Slack user is `!link`ed, their Slack-owned connections move to their
   * dashboard user, grants and all, so the dashboard lists them too. Unlinking
   * leaves them there. Run at link time and again before each read, so a link
   * made before this existed, or a connect that finished after it, catches up.
   * Never throws: a failure is logged and the next read tries again.
   */
  async adopt(slackUserId: string): Promise<number> {
    const member = this.deps.linkOfSlack(slackUserId);
    if (!member) return 0;
    try {
      return await this.deps.move(slackOwner(slackUserId), member);
    } catch (error) {
      console.error("computer_connections_adopt_failed", { error: error instanceof Error ? error.message : String(error) });
      return 0;
    }
  }

  /** The Slack user's identities that own connections: their Slack user and, once `!link`ed, their dashboard user. */
  private owners(slackUserId: string): string[] {
    return [slackOwner(slackUserId), this.deps.linkOfSlack(slackUserId)].filter((o): o is string => Boolean(o));
  }

  private async own(slackUserId: string, service: string): Promise<OwnConnection[]> {
    await this.adopt(slackUserId);
    const lists = await Promise.all(this.owners(slackUserId).map(async (ownerUserId) => (await this.deps.grantable(ownerUserId, service)).map((c) => ({ ...c, ownerUserId }))));
    return lists.flat();
  }

  /** After a grant: the request message says so, and the session that asked continues. */
  private async finish(
    session: Session,
    request: { channelId?: string; requestTs?: string; service: string },
    name: string,
    userId: string,
    scope: GrantScope,
    label: string,
  ): Promise<void> {
    const where = scope === "session" ? "this thread" : "their threads";
    const note = `:link: <@${userId}> granted ${escapeMrkdwn(name)} (\`${escapeMrkdwn(label)}\`) to ${where}.`;
    if (request.requestTs && request.channelId) await this.deps.slack("chat.update", { channel: request.channelId, ts: request.requestTs, text: note, blocks: [] });
    else await this.deps.slack("chat.postMessage", { channel: session.channelId, thread_ts: session.threadTs, text: note });
    // The session asked and is waiting: tell it, when the grant reaches it.
    const applies = scope === "session" || session.ownerId === userId;
    if (request.requestTs && applies) {
      // A connector's name is some member's words: quoted, so the agent does not read it as ours.
      const what = isConnectorId(request.service) ? `"${plainName(name) || "connector"}"` : name;
      await this.deps.wake(session, userId, `${what} is granted to this session (connection "${plainName(label)}"). Continue.`, request.requestTs);
    }
  }

  /** Whether the dashboard user is the Slack user who clicked: their `!link`, or the same email. */
  private samePerson(link: ConnectionLink, dashboardUserId: string, email: string | undefined): boolean {
    if (this.deps.linkOfSlack(link.slackUserId) === dashboardUserId) return true;
    // The computer's no-reply address for a Slack user with no email is nobody's sign-in.
    const slackEmail = this.deps.slackEmail(link.slackUserId)?.toLowerCase();
    if (!email || !slackEmail || slackEmail === noReplyGitEmail(link.slackUserId)) return false;
    return slackEmail === email.toLowerCase();
  }

  /** What people call the service or connector; null when the connector is gone. */
  private async nameOf(service: string): Promise<string | null> {
    return isConnectorId(service) ? this.deps.connectorName(service) : serviceName(service);
  }

  private async refusal(session: Session, userId: string, service: string, name: string): Promise<string | undefined> {
    if (isConnectorId(service) && session.ownerId !== userId) return ownerOnlyText(escapeMrkdwn(name));
    return this.driverRefusal(session.key, userId, name);
  }

  /** Why the Slack user may not grant a connection to the session, or undefined when they may. */
  private async driverRefusal(sessionKey: string, userId: string, name: string): Promise<string | undefined> {
    try {
      if (await this.deps.publishedBot(sessionKey)) return PUBLISHED_BOT_TEXT;
      return (await this.deps.instructs(sessionKey, userId)) ? undefined : driversOnlyText(name);
    } catch {
      return LOOKUP_FAILED_TEXT;
    }
  }

  private async ephemeral(ctx: OpenContext, session: Session, text: string): Promise<void> {
    const r = await this.deps.slack("chat.postEphemeral", {
      channel: ctx.channelId ?? session.channelId,
      user: ctx.userId,
      thread_ts: ctx.threadTs ?? session.threadTs,
      text,
    });
    if (!r.ok) console.error("connection_refusal_failed", { error: r.error });
  }
}

function decodeRevoke(value: string): { c: string; sc: ComputerGrantScope; su: string } | null {
  try {
    const d = JSON.parse(value) as { c?: unknown; sc?: unknown; su?: unknown } | null;
    return typeof d?.c === "string" && (d.sc === "session" || d.sc === "user" || d.sc === "everyone") && typeof d.su === "string"
      ? { c: d.c, sc: d.sc, su: d.su }
      : null;
  } catch {
    return null;
  }
}

function linkError(reason: "unknown" | "claimed"): { ok: false; status: number; error: string } {
  return reason === "claimed"
    ? { ok: false, status: 403, error: "This link was already opened. Click Grant in the thread again for a new one." }
    : { ok: false, status: 404, error: "This link has expired or was used. Click Grant in the thread again for a new one." };
}
