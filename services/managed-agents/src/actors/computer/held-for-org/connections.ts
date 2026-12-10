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

import { base64url } from "../../../encoding/base64url.js";
import { noReplyGitEmail } from "../../../host-protocol/person.js";
import { LOOKUP_FAILED_TEXT } from "../../../slack-api/threads.js";
import type { SlackResult } from "../../../slack-api/web-api.js";
import type { ConnectionLink, ConnectionLinks } from "./connection-links.js";

export const CONNECTION_VIEW = "computer_connection";
// GitHub is not here: the computer uses the organization's GitHub App.
export const CONNECTION_SERVICES = ["linear", "gmail", "calendar", "drive", "sheets"] as const;
const PREFIX = "cn:";

/** Ephemeral or modal error: the clicker cannot drive the session that asked. */
export const driversOnlyText = (name: string) => `Only people who can drive this session can grant it ${name}. Ask its owner to share it with you first.`;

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
  /** The dashboard user a Slack user linked with `!link`. */
  linkOfSlack: (slackUserId: string) => string | undefined;
  grantable: (dashboardUserId: string, service: string) => Promise<GrantableConnection[]>;
  /** Grants a connection the dashboard user owns; throws when they do not, or it cannot be granted. */
  grant: (input: { connectionId: string; ownerUserId: string; scope: GrantScope; subject: string; grantedBy: string }) => Promise<void>;
  wake: (session: Session, userId: string, text: string, ts: string) => Promise<void>;
  /** https://app.opencomputer.dev */
  origin: () => string;
  /** One-time Connect links, for a clicker with nothing to grant yet. */
  links: Pick<ConnectionLinks, "mint" | "claim" | "spend">;
  /** The Slack user's email, when the computer knows it, to tell whether a dashboard user is the same person. */
  slackEmail: (slackUserId: string) => string | undefined;
  threadUrl: (session: Session) => string | undefined;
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

/** What the button carries: the session and the service. */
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
    return typeof d?.k === "string" && isService(d.s) ? { k: d.k, s: d.s } : null;
  } catch {
    return null;
  }
}

const isService = (s: unknown): s is string => typeof s === "string" && (CONNECTION_SERVICES as readonly string[]).includes(s);

export function serviceName(service: string): string {
  return { linear: "Linear", gmail: "Gmail", calendar: "Google Calendar", drive: "Google Drive", sheets: "Google Sheets" }[service] ?? service;
}

type Block = Record<string, unknown>;
const text = (t: string) => ({ type: "mrkdwn", text: t });
const plain = (t: string) => ({ type: "plain_text", text: t.slice(0, 75) });

export function requestBlocks(d: ButtonData, reason: string): Block[] {
  const name = serviceName(d.s);
  return [
    { type: "section", text: text(`:link: *This session asks to use ${name}*\n${reason.slice(0, 500)}`) },
    { type: "actions", elements: [{ type: "button", text: plain(`Grant ${name}`), action_id: connectionButtonId(d), value: d.s, style: "primary" }] },
    { type: "context", elements: [text("Opens a private form listing your own connections. Nothing is granted until you choose.")] },
  ];
}

function infoModal(title: string, body: string, link?: { label: string; url: string }): Record<string, unknown> {
  return {
    type: "modal",
    title: plain(title.slice(0, 24)),
    close: plain("Close"),
    blocks: [
      { type: "section", text: text(body) },
      ...(link ? [{ type: "actions", elements: [{ type: "button", text: plain(link.label), url: link.url, style: "primary" }] }] : []),
    ],
  };
}

export function grantModal(meta: ModalData, connections: GrantableConnection[], otherOwner?: string): Record<string, unknown> {
  const name = serviceName(meta.s);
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
      { type: "context", elements: [text("The computer calls the service as you, for the sessions you choose. Revoke it any time.")] },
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
    if (!isService(req.service)) throw new Error(`unknown service ${String(req.service)}: use one of ${CONNECTION_SERVICES.join(", ")}`);
    const reason = typeof req.reason === "string" ? req.reason : "";
    const r = await this.deps.slack("chat.postMessage", {
      channel: session.channelId,
      thread_ts: session.threadTs,
      text: `This session asks to use ${serviceName(req.service)}: ${reason}`,
      blocks: requestBlocks({ k: session.key, s: req.service }, reason),
    });
    if (!r.ok) throw new Error(`Slack post failed: ${r.error ?? "unknown_error"}`);
  }

  /** A click on "Grant …": the clicker's own connections, or how to get one (the trigger expires in 3 s). */
  async open(actionId: string, triggerId: string, ctx: OpenContext): Promise<void> {
    const d = decodeConnectionButtonId(actionId);
    if (!d) return;
    const session = this.deps.session(d.k);
    const name = serviceName(d.s);
    if (session) {
      const refusal = await this.driverRefusal(session.key, ctx.userId, name);
      if (refusal) return this.ephemeral(ctx, session, refusal);
    }
    const user = this.deps.linkOfSlack(ctx.userId);
    let view: Record<string, unknown>;
    const connections = session && user ? await this.deps.grantable(user, d.s) : [];
    if (!session) {
      view = infoModal("Session ended", "That session has ended; nothing to grant.");
    } else if (connections.length) {
      const meta: ModalData = {
        ...d,
        ...(ctx.channelId ? { ch: ctx.channelId } : {}),
        th: session.threadTs,
        ...(ctx.messageTs ? { rq: ctx.messageTs } : {}),
      };
      view = grantModal(meta, connections, session.ownerId !== ctx.userId ? session.ownerId : undefined);
    } else {
      // Nothing to grant yet, or no `!link`: a link only this clicker sees,
      // to sign in, connect and grant on the dashboard, then back here.
      const token = await this.deps.links.mint({
        slackUserId: ctx.userId,
        sessionKey: session.key,
        service: d.s,
        ...(ctx.channelId ? { channelId: ctx.channelId } : {}),
        ...(ctx.messageTs ? { requestTs: ctx.messageTs } : {}),
      });
      view = infoModal(
        `Connect ${name}`,
        `Connect your ${name} on OpenComputer and grant it to this session; the thread continues once it is granted. The link is yours alone and works once, for 30 minutes.`,
        { label: `Connect ${name}`, url: `${this.deps.origin()}/computer/connect?link=${encodeURIComponent(token)}` },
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
    if (typeof meta?.k !== "string" || !isService(meta.s)) return { errors: { conn: "This form is out of date; click the button again." } };
    const values = view.state?.values ?? {};
    const connectionId = values.conn?.v?.selected_option?.value ?? "";
    const scope = values.scope?.v?.selected_option?.value;
    if (!connectionId) return { errors: { conn: "Choose a connection." } };
    if (scope !== "session" && scope !== "user") return { errors: { scope: "Choose who it is for." } };
    const session = this.deps.session(meta.k);
    if (!session) return { errors: { conn: "This session has ended." } };
    const refusal = await this.driverRefusal(session.key, userId, serviceName(meta.s));
    if (refusal) return { errors: { conn: refusal } };
    const user = this.deps.linkOfSlack(userId);
    if (!user) return { errors: { conn: "Link your Slack user to OpenComputer first (`!link`)." } };
    // The owner check: grantable lists only this person's own connections.
    const connection = (await this.deps.grantable(user, meta.s)).find((c) => c.id === connectionId);
    if (!connection) return { errors: { conn: "That connection is not yours, or can no longer be granted." } };
    try {
      await this.deps.grant({ connectionId, ownerUserId: user, scope, subject: scope === "session" ? session.key : userId, grantedBy: userId });
    } catch (error) {
      return { errors: { conn: error instanceof Error ? error.message : "Could not grant it." } };
    }
    console.log("computer_connection_granted", { service: meta.s, scope, by: userId, session: session.key });
    return { after: () => this.finish(session, { channelId: meta.ch, requestTs: meta.rq }, meta.s, userId, scope, connection.label) };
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
    return { ok: true, value: { after: () => this.finish(session, link, link.service, link.slackUserId, scope, connection.label) } };
  }

  /** After a grant: the request message says so, and the session that asked continues. */
  private async finish(
    session: Session,
    request: { channelId?: string; requestTs?: string },
    service: string,
    userId: string,
    scope: GrantScope,
    label: string,
  ): Promise<void> {
    const name = serviceName(service);
    const where = scope === "session" ? "this thread" : "their threads";
    const note = `:link: <@${userId}> granted ${name} (\`${label}\`) to ${where}.`;
    if (request.requestTs && request.channelId) await this.deps.slack("chat.update", { channel: request.channelId, ts: request.requestTs, text: note, blocks: [] });
    else await this.deps.slack("chat.postMessage", { channel: session.channelId, thread_ts: session.threadTs, text: note });
    // The session asked and is waiting: tell it, when the grant reaches it.
    const applies = scope === "session" || session.ownerId === userId;
    if (request.requestTs && applies) {
      await this.deps.wake(session, userId, `${name} is granted to this session (connection "${label}"). Continue.`, request.requestTs);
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

  /** Why the Slack user may not grant a connection to the session, or undefined when they can drive it. */
  private async driverRefusal(sessionKey: string, userId: string, name: string): Promise<string | undefined> {
    try {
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

function linkError(reason: "unknown" | "claimed"): { ok: false; status: number; error: string } {
  return reason === "claimed"
    ? { ok: false, status: 403, error: "Someone else opened this link first. Click Grant in the thread again for a new one." }
    : { ok: false, status: 404, error: "This link has expired or was used. Click Grant in the thread again for a new one." };
}
