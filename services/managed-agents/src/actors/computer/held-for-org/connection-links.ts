// One-time Connect links for a connection a session asked for (work 080,
// step 3: "Nothing connected" in the Experience in Slack table). The Grant
// button's private modal carries one when the clicker has nothing to grant
// yet, or has not linked their Slack user: the dashboard page it opens signs
// them in, connects the service if needed, and grants from there.
//
// A link is minted only for a Slack user who clicked (a Slack-signed
// interaction) and could drive the session, and only that person sees it.
// Only its hash is stored. It expires after LINK_TTL_MS, is bound to the
// first dashboard user who opens it (another gets nothing), and is spent by
// the grant. It carries no authority of its own: the grant still needs a
// connection the signed-in user owns, and the Slack user must still drive
// the session then.
//
// Slack-native (Mohamed, 2026-12-17): the same link also connects with no
// OpenComputer sign-in. Opened that way it is claimed for the Slack user
// (`slackOwner`), runs the service's OAuth, and the connection it starts is
// owned by that Slack user; the provider's callback finds the link by that
// connection and grants it. Its token travels in the URL fragment, so no
// server or log sees it; opening the page changes nothing, its button posts
// the token, and that first post spends the link for anyone else.

import { bytesToBase64Url, sha256Hex } from "../../../crypto/seal.js";

export const LINK_TTL_MS = 30 * 60_000;

/** The owner of a connection made from Slack with no OpenComputer sign-in: the Slack user. */
export const slackOwner = (slackUserId: string) => `slack:${slackUserId}`;

export interface ConnectionLink {
  /** The Slack user who clicked Grant: the grant is made for them. */
  slackUserId: string;
  sessionKey: string;
  service: string;
  /** The request message, to update once granted, and the reason to wake the session. */
  channelId?: string;
  requestTs?: string;
  /** The dashboard user who opened the link first, or `slackOwner` when opened to connect from Slack. */
  claimedBy?: string;
  /** The connection a Slack-native connect started, granted once the provider confirms it. */
  connectionId?: string;
  expiresAt: number;
}

export type LinkLookup = { ok: true; link: ConnectionLink } | { ok: false; reason: "unknown" | "claimed" };

type Row = {
  slack_user: string;
  session_key: string;
  service: string;
  channel_id: string | null;
  request_ts: string | null;
  claimed_by: string | null;
  connection_id: string | null;
  expires_at: number;
};

const toLink = (r: Row): ConnectionLink => ({
  slackUserId: r.slack_user,
  sessionKey: r.session_key,
  service: r.service,
  ...(r.channel_id ? { channelId: r.channel_id } : {}),
  ...(r.request_ts ? { requestTs: r.request_ts } : {}),
  ...(r.claimed_by ? { claimedBy: r.claimed_by } : {}),
  ...(r.connection_id ? { connectionId: r.connection_id } : {}),
  expiresAt: r.expires_at,
});

export class ConnectionLinks {
  constructor(
    private readonly sql: SqlStorage,
    private readonly now: () => number = Date.now,
  ) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS connection_links (
        token_hash TEXT PRIMARY KEY,
        slack_user TEXT NOT NULL,
        session_key TEXT NOT NULL,
        service TEXT NOT NULL,
        channel_id TEXT,
        request_ts TEXT,
        claimed_by TEXT,
        connection_id TEXT,
        expires_at INTEGER NOT NULL
      );
    `);
    // Tables from before Slack-native connect.
    const columns = [...sql.exec<{ name: string }>("PRAGMA table_info(connection_links)")].map((c) => c.name);
    if (!columns.includes("connection_id")) sql.exec("ALTER TABLE connection_links ADD COLUMN connection_id TEXT");
  }

  /** A new link's token, shown once (in the clicker's modal); expired ones are dropped. */
  async mint(input: Omit<ConnectionLink, "claimedBy" | "expiresAt">): Promise<string> {
    this.sql.exec("DELETE FROM connection_links WHERE expires_at <= ?", this.now());
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const token = bytesToBase64Url(bytes);
    this.sql.exec(
      "INSERT INTO connection_links (token_hash, slack_user, session_key, service, channel_id, request_ts, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      await sha256Hex(token),
      input.slackUserId,
      input.sessionKey,
      input.service,
      input.channelId ?? null,
      input.requestTs ?? null,
      this.now() + LINK_TTL_MS,
    );
    return token;
  }

  /** Opens a link for a dashboard user: the first to open it keeps it. */
  async claim(token: string, dashboardUserId: string): Promise<LinkLookup> {
    const hash = await sha256Hex(token);
    this.sql.exec("UPDATE connection_links SET claimed_by = ? WHERE token_hash = ? AND claimed_by IS NULL AND expires_at > ?", dashboardUserId, hash, this.now());
    return this.lookup(hash, dashboardUserId);
  }

  /**
   * Opens a link to connect from Slack, once: the first open claims it for the Slack user who
   * clicked, and any later one (a leaked or replayed link) is refused. Nor can a dashboard user open it after.
   */
  async claimForSlack(token: string): Promise<LinkLookup> {
    const hash = await sha256Hex(token);
    const row = [...this.sql.exec<Row>("SELECT * FROM connection_links WHERE token_hash = ? AND expires_at > ?", hash, this.now())][0];
    if (!row) return { ok: false, reason: "unknown" };
    const owner = slackOwner(row.slack_user);
    const claimed = this.sql.exec("UPDATE connection_links SET claimed_by = ? WHERE token_hash = ? AND claimed_by IS NULL", owner, hash).rowsWritten;
    if (!claimed) return { ok: false, reason: "claimed" };
    return { ok: true, link: toLink({ ...row, claimed_by: owner }) };
  }

  /** The connection a Slack-native connect started from this link. */
  async pend(token: string, connectionId: string): Promise<void> {
    this.sql.exec("UPDATE connection_links SET connection_id = ? WHERE token_hash = ?", connectionId, await sha256Hex(token));
  }

  /**
   * The provider confirmed a connection: every live link that started it, spent. More than one when
   * the same Slack user connected the same service from two threads (the connection is reused).
   */
  takeByConnection(connectionId: string): ConnectionLink[] {
    const rows = [...this.sql.exec<Row>("SELECT * FROM connection_links WHERE connection_id = ? AND expires_at > ?", connectionId, this.now())];
    this.sql.exec("DELETE FROM connection_links WHERE connection_id = ?", connectionId);
    return rows.map(toLink);
  }

  /** Spends a link its dashboard user opened: it answers once. */
  async spend(token: string, dashboardUserId: string): Promise<LinkLookup> {
    const hash = await sha256Hex(token);
    const found = this.lookup(hash, dashboardUserId);
    if (found.ok) this.sql.exec("DELETE FROM connection_links WHERE token_hash = ?", hash);
    return found;
  }

  private lookup(hash: string, dashboardUserId: string): LinkLookup {
    const row = [...this.sql.exec<Row>("SELECT * FROM connection_links WHERE token_hash = ? AND expires_at > ?", hash, this.now())][0];
    if (!row) return { ok: false, reason: "unknown" };
    if (row.claimed_by !== dashboardUserId) return { ok: false, reason: "claimed" };
    return { ok: true, link: toLink(row) };
  }
}
