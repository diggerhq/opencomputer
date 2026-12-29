/**
 * Connectors, their connections, reviewed tools and grants (design 032 §3), in the organization's
 * Account object beside the connections people have at built-in services. A connector's connection
 * is a row of `connections` (kind `connector`) and what only it has, here; so its credential is
 * sealed, and its owner moves, as every other connection's.
 *
 * Handed out over RPC by `AccountDurableObject.connectors()`. Who may call what is the caller's check.
 */

import { RpcTarget } from "cloudflare:workers";

import { plainName } from "../../../../../computer/contracts/plain-name.js";
import type { ComputerGrantScope } from "../../protocol.js";
import type { ComputerGrantAudience } from "../computer-grants.js";
import type {
  CallAdmission,
  CallEnd,
  CallJudgement,
  CallNote,
  Connector,
  ConnectorAuth,
  ConnectorConnection,
  ConnectorConnectionState,
  ConnectorGrant,
  HeaderCredential,
  OfferedTool,
  RemoteAccess,
  RemoteProtocol,
  RetryKey,
  ReviewedTool,
  ToolDefinition,
  ToolInventory,
  ToolPin,
} from "./contract.js";
import { aliasCandidates, definitionDigest, nameStem } from "./definition.js";
import { mayCarryKey } from "./network.js";
import { catalogueForget, type CatalogueCredential } from "./catalogue.js";
import { discoverSignIn, NoTokensThere, noTokensThere, RENEW_BEFORE_MS, renewTokens, type OAuthClient, type OAuthCredential, type SignedIn, type SignIn } from "./oauth.js";
import { challengeOf } from "./probe.js";
import { gives, grantsInReach } from "./reach.js";

/** How long a listing is trusted: a call after it lists the tools again first. */
export const LISTING_TRUSTED_MS = 60_000;
/** Longer than a call may take, so a lease whose caller died is let go. */
const LEASE_MS = 6 * 60_000;
const CALLS_PER_SESSION = 8;
const CALLS_PER_CONNECTION = 32;
/** An older-protocol session unused this long is opened again. */
const REMOTE_SESSION_MS = 24 * 60 * 60_000;
const MACHINE_NAME_MAX = 24;
const AUDIT_MS = 90 * 24 * 60 * 60_000;
const RETRY_MS = 24 * 60 * 60_000;
/** How long a person has to open the page they connect on, and then to finish at the service. */
export const CONNECT_MS = 30 * 60_000;
/** The refusals that say a sign-in is over (RFC 6749 5.2), and GitHub's and Slack's own words for the first. After any other, a later try may pass. */
const REFUSED_FOR_GOOD = ["invalid_grant", "invalid_client", "unauthorized_client", "bad_refresh_token", "invalid_refresh_token"];

const WANTED_SCOPES_MAX = 200;

type Row = Record<string, SqlStorageValue>;

export function ensureConnectorSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS connectors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      machine_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      url TEXT NOT NULL,
      auth TEXT NOT NULL,
      issuer TEXT,
      added_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS connector_connections (
      connection_id TEXT PRIMARY KEY,
      connector_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      listed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS connector_connections_connector
      ON connector_connections(connector_id);
    CREATE TABLE IF NOT EXISTS connector_tools (
      connection_id TEXT NOT NULL,
      name TEXT NOT NULL,
      position INTEGER NOT NULL,
      digest TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      approved_digest TEXT,
      approved_definition_json TEXT,
      PRIMARY KEY(connection_id, name)
    );
    -- Never deleted: an alias stands in transcripts, and has one meaning for good.
    CREATE TABLE IF NOT EXISTS connector_tool_aliases (
      alias TEXT PRIMARY KEY COLLATE NOCASE,
      connection_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      digest TEXT NOT NULL,
      UNIQUE(connection_id, tool, digest)
    );
    CREATE TABLE IF NOT EXISTS connector_grants (
      connection_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      scope_subject TEXT NOT NULL,
      tools_json TEXT,
      scopes_json TEXT,
      granted_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(connection_id, scope, scope_subject)
    );
    -- How a server is spoken to; with the older protocol, one session per thread.
    CREATE TABLE IF NOT EXISTS connector_remote_protocols (
      connection_id TEXT NOT NULL,
      thread TEXT NOT NULL,
      version TEXT NOT NULL,
      session_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(connection_id, thread)
    );
    -- The audit: every call a session made, refused ones too. Never its arguments or its answer.
    CREATE TABLE IF NOT EXISTS connector_calls (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      session TEXT NOT NULL,
      subject TEXT NOT NULL,
      alias TEXT NOT NULL,
      connector_id TEXT,
      connection_id TEXT,
      tool TEXT,
      digest TEXT,
      outcome TEXT NOT NULL,
      argument_bytes INTEGER NOT NULL,
      answer_bytes INTEGER,
      ended_at INTEGER,
      request_id TEXT
    );
    CREATE INDEX IF NOT EXISTS connector_calls_at ON connector_calls(at);
    CREATE TABLE IF NOT EXISTS connector_creates (
      caller TEXT NOT NULL,
      retry_key TEXT NOT NULL,
      body TEXT NOT NULL,
      made_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(caller, retry_key)
    );
    -- The platform as a connector's service knows it (./oauth.ts, ClientPlace).
    CREATE TABLE IF NOT EXISTS connector_clients (
      connector_id TEXT PRIMARY KEY,
      origin TEXT NOT NULL,
      entered INTEGER NOT NULL,
      client_ciphertext TEXT NOT NULL,
      client_iv TEXT NOT NULL,
      expires_at INTEGER
    );
    -- A person on their way through a service's sign-in; the row goes when they come back.
    CREATE TABLE IF NOT EXISTS connector_sign_ins (
      connection_id TEXT PRIMARY KEY,
      state_hash TEXT NOT NULL UNIQUE,
      client_id TEXT NOT NULL,
      sealed_ciphertext TEXT NOT NULL,
      sealed_iv TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    -- Scopes a server said a call needed: the next sign-in at the connector asks for them too.
    CREATE TABLE IF NOT EXISTS connector_wanted_scopes (
      connector_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      PRIMARY KEY(connector_id, scope)
    );
    -- Connections the service ended, which their owner did not mean to.
    CREATE TABLE IF NOT EXISTS connector_lost_sign_ins (
      connection_id TEXT PRIMARY KEY
    );
    -- Connections whose server has not listed its tools since then, and what it did instead.
    CREATE TABLE IF NOT EXISTS connector_problems (
      connection_id TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      since INTEGER NOT NULL
    );
  `);
  // Whether the request made it, or found it already there.
  if (![...sql.exec("PRAGMA table_info(connector_creates)")].some((column) => column.name === "found")) {
    sql.exec("ALTER TABLE connector_creates ADD COLUMN found INTEGER NOT NULL DEFAULT 0");
  }
}

export interface ConnectorStoreDeps {
  storage: () => DurableObjectStorage;
  encrypt: (value: string) => Promise<{ ciphertext: string; iv: string }>;
  decrypt: (ciphertext: string, iv: string) => Promise<string>;
  /** Ends a connection, with its credential and grants. */
  disconnect: (connectionId: string) => void;
  /** The Composio project's key, which reaches a catalogue connection's session; absent where there is no catalogue. */
  catalogueKey?: () => string | undefined;
}

export type ApprovalOutcome = { inventory: ToolInventory } | { refused: "not_found" | "revision_moved" | "unknown_digest" };
export type UnapprovalOutcome = { inventory: ToolInventory } | { refused: "not_found" | "unknown_digest" };
export type GrantOutcome = { grant: ConnectorGrant } | { refused: "not_found" | "not_connected" | "no_approved_tools" | "tool_not_approved" };

export type DeleteOutcome = { deleted: true } | { refused: "not_found" } | { refused: "in_use"; connections: number };
/** A connection, its connector, and whether a tool somebody approved has changed since. */
export interface ConnectionView {
  connection: ConnectorConnection;
  connector: Connector;
  tools: ToolCounts;
  /** Disconnected because the service no longer took its sign-in. */
  lost: boolean;
  /** Why its tools could not be listed again, until they are. */
  problem: { message: string; since: string } | null;
}
/** From what is stored, so that a list of connections asks no server. `changed`: held, and another definition of it is approved. */
export interface ToolCounts {
  total: number;
  approved: number;
  held: number;
  changed: number;
}
export interface Page<T> {
  items: T[];
  /** Where the next page starts; null at the end. */
  after: number | null;
}
/** What a connection keeps sealed: the header a person entered, or the tokens of their sign-in. */
type Credential = { header: HeaderCredential } | { oauth: OAuthCredential } | { catalogue: CatalogueCredential };

const bearer = (token: string): HeaderCredential => ({ name: "authorization", value: `Bearer ${token}` });
/** One more row than a page holds is read, to know whether there is a next one. */
const pageOf = <T>(rows: Row[], limit: number, item: (row: Row) => T): Page<T> => ({
  items: rows.slice(0, limit).map(item),
  after: rows.length > limit ? Number(rows[limit - 1]!.at) : null,
});
/** An address with and without its last slash is one server's, and `%6d` is an `m` (RFC 3986 6.2.2). */
const sameAddress = (href: string) => {
  const url = new URL(href);
  return `${url.host}${url.pathname.replace(/\/+$/, "")}${url.search}`.replace(/%[0-9a-f]{2}/gi, (code) => {
    const plain = String.fromCharCode(parseInt(code.slice(1), 16));
    return /[\w.~-]/.test(plain) ? plain : code.toUpperCase();
  });
};
const opaque = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;

export class ConnectorStore extends RpcTarget {
  readonly #deps: ConnectorStoreDeps;
  /** Calls under way. Memory only: an object that restarts has none it could still bound. */
  readonly #leases = new Map<string, { connectionId: string; thread: string; until: number }>();
  /** Renewals under way: a refresh token is spent once, and whoever else needs it waits for the same answer. */
  readonly #renewing = new Map<string, Promise<OAuthCredential | null>>();

  constructor(deps: ConnectorStoreDeps) {
    super();
    this.#deps = deps;
  }

  // ── Connectors ─────────────────────────────────────────────────────────────

  /** Adds a server, or answers with the one already at its address: a second account there is a second connection. */
  createConnector(
    input: { name: string; url: string; auth: ConnectorAuth; issuer?: string; addedBy: string; retry?: RetryKey },
  ): { connector: Connector; made: boolean } {
    return this.#deps.storage().transactionSync(() => {
      const before = input.retry && this.madeBefore(input.retry);
      if (before && "id" in before) return { connector: this.connector(before.id)!, made: before.made };
      const there = this.connectorAt(input.url, input.retry);
      if (there) return { connector: there, made: false };
      const id = opaque("cn");
      const now = new Date().toISOString();
      this.#sql.exec(
        `INSERT INTO connectors (id, name, machine_name, url, auth, issuer, added_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, input.name, this.#freeMachineName(input.name), input.url, input.auth, input.issuer ?? null, input.addedBy, now, now,
      );
      if (input.retry) this.#remember(input.retry, id);
      return { connector: this.connector(id)!, made: true };
    });
  }

  /**
   * The connector at an address that `publicHttpsUrl` wrote down; the oldest, where there were two before this was so.
   * A create that finds one is answered with it, so its retry key is kept like any other's.
   */
  connectorAt(url: string, retry?: RetryKey): Connector | null {
    const same = sameAddress(url);
    const row = this.#rows("SELECT id, url FROM connectors ORDER BY rowid").find((each) => sameAddress(String(each.url)) === same);
    if (!row) return null;
    if (retry) this.#remember(retry, String(row.id), false);
    return this.connector(String(row.id));
  }

  connector(id: string): Connector | null {
    const row = this.#rows("SELECT * FROM connectors WHERE id = ?", id)[0];
    return row ? connectorFromRow(row) : null;
  }

  listConnectors(after: number, limit: number): Page<Connector> {
    return pageOf(this.#rows("SELECT rowid AS at, * FROM connectors WHERE rowid > ? ORDER BY rowid LIMIT ?", after, limit + 1), limit, connectorFromRow);
  }

  /** The one with that id, else every one of that name, as an agent is shown names (`plainName`). */
  connectorsCalled(wanted: string): Connector[] {
    const byId = this.connector(wanted);
    if (byId) return [byId];
    const called = (name: string) => plainName(name).toLowerCase();
    return called(wanted) ? this.#rows("SELECT * FROM connectors ORDER BY rowid").map(connectorFromRow).filter((c) => called(c.name) === called(wanted)) : [];
  }

  renameConnector(id: string, name: string): Connector | null {
    this.#sql.exec("UPDATE connectors SET name = ?, updated_at = ? WHERE id = ?", name, new Date().toISOString(), id);
    return this.connector(id);
  }

  /** Refused while an account is connected or being connected at it; disconnected ones go with it. */
  deleteConnector(id: string): DeleteOutcome {
    return this.#deps.storage().transactionSync((): DeleteOutcome => {
      if (!this.connector(id)) return { refused: "not_found" };
      const at = this.#rows(
        "SELECT c.id, c.status FROM connector_connections k JOIN connections c ON c.id = k.connection_id WHERE k.connector_id = ?",
        id,
      );
      const inUse = at.filter((row) => row.status !== "disconnected").length;
      if (inUse > 0) return { refused: "in_use", connections: inUse };
      for (const row of at) {
        this.forget(String(row.id), true);
        this.#sql.exec("DELETE FROM connections WHERE id = ?", row.id!);
      }
      this.#sql.exec("DELETE FROM connector_wanted_scopes WHERE connector_id = ?", id);
      this.#sql.exec("DELETE FROM connector_clients WHERE connector_id = ?", id);
      this.#sql.exec("DELETE FROM connectors WHERE id = ?", id);
      return { deleted: true };
    });
  }

  /** What a create with this retry key made or found, if it did and that is still there. */
  madeBefore(retry: RetryKey): { id: string; made: boolean } | { conflict: true } | null {
    const row = this.#rows(
      "SELECT body, made_id, found FROM connector_creates WHERE caller = ? AND retry_key = ? AND created_at > ?",
      retry.caller, retry.key, Date.now() - RETRY_MS,
    )[0];
    if (!row) return null;
    if (row.body !== retry.body) return { conflict: true };
    const id = String(row.made_id);
    return this.connector(id) || this.connection(id) ? { id, made: !row.found } : null;
  }

  #remember(retry: RetryKey, id: string, made = true): void {
    this.#sql.exec("DELETE FROM connector_creates WHERE created_at <= ?", Date.now() - RETRY_MS);
    this.#sql.exec(
      "INSERT OR REPLACE INTO connector_creates (caller, retry_key, body, made_id, created_at, found) VALUES (?, ?, ?, ?, ?, ?)",
      retry.caller, retry.key, retry.body, id, Date.now(), made ? 0 : 1,
    );
  }

  // ── Connections ────────────────────────────────────────────────────────────

  createConnection(input: { connectorId: string; ownerUserId: string; label: string; retry?: RetryKey }): ConnectorConnection | null {
    return this.#deps.storage().transactionSync(() => {
      if (!this.connector(input.connectorId)) return null;
      const before = input.retry && this.madeBefore(input.retry);
      if (before && "id" in before) return this.connection(before.id);
      const id = opaque("con");
      const now = new Date().toISOString();
      this.#sql.exec(
        `INSERT INTO connections (id, kind, provider, label, owner_user_id, agent_id, alias, scopes_json, status, created_at, updated_at)
         VALUES (?, 'connector', 'connector', ?, ?, '', '', '[]', 'pending', ?, ?)`,
        id, input.label, input.ownerUserId, now, now,
      );
      this.#sql.exec("INSERT INTO connector_connections (connection_id, connector_id) VALUES (?, ?)", id, input.connectorId);
      if (input.retry) this.#remember(input.retry, id);
      return this.connection(id);
    });
  }

  connection(id: string): ConnectorConnection | null {
    const row = this.#rows(
      `SELECT c.*, k.connector_id, k.listed_at FROM connector_connections k
       JOIN connections c ON c.id = k.connection_id WHERE k.connection_id = ?`,
      id,
    )[0];
    return row ? connectionFromRow(row) : null;
  }

  view(id: string): ConnectionView | null {
    const connection = this.connection(id);
    if (!connection) return null;
    const counted = this.#rows(
      `SELECT count(*) AS total, count(CASE WHEN approved_digest = digest THEN 1 END) AS approved,
              count(CASE WHEN approved_digest != digest THEN 1 END) AS changed
       FROM connector_tools WHERE connection_id = ?`,
      id,
    )[0]!;
    const [total, approved, changed] = [Number(counted.total), Number(counted.approved), Number(counted.changed)];
    const lost = this.#rows("SELECT 1 FROM connector_lost_sign_ins WHERE connection_id = ?", id).length > 0;
    const problem = this.#rows("SELECT message, since FROM connector_problems WHERE connection_id = ?", id)[0];
    return {
      connection,
      connector: this.connector(connection.connectorId)!,
      tools: { total, approved, held: total - approved, changed },
      lost,
      problem: problem ? { message: String(problem.message), since: new Date(Number(problem.since)).toISOString() } : null,
    };
  }

  /** The connections at a connector, one person's or, without an owner, everybody's. */
  listConnections(input: { connectorId: string; ownerUserId?: string; after: number; limit: number }): Page<ConnectionView> {
    const rows = this.#rows(
      `SELECT k.rowid AS at, k.connection_id FROM connector_connections k JOIN connections c ON c.id = k.connection_id
       WHERE k.connector_id = ? AND (? IS NULL OR c.owner_user_id = ?) AND k.rowid > ? ORDER BY k.rowid LIMIT ?`,
      input.connectorId, input.ownerUserId ?? null, input.ownerUserId ?? null, input.after, input.limit + 1,
    );
    return pageOf(rows, input.limit, (row) => this.view(String(row.connection_id))!);
  }

  /** A person's connections at a connector that a session could use now: those with an approved tool. */
  grantable(connectorId: string, ownerUserId: string): Array<{ id: string; label: string; displayName?: string }> {
    return this.listConnections({ connectorId, ownerUserId, after: 0, limit: 100 }).items
      .filter(({ connection, tools }) => connection.state === "connected" && tools.approved > 0)
      .map(({ connection: { id, label, account } }) => ({ id, label, ...(account?.name ? { displayName: account.name } : {}) }));
  }

  /** The connection, while it still waits for the credential its owner is to give in this way. */
  waiting(connectionId: string, auth: "header" | "oauth" | "catalogue"): ConnectionView | null {
    const view = this.view(connectionId);
    return view && view.connector.auth === auth && view.connection.state === "pending" && !view.connection.hasCredential ? view : null;
  }

  /** Gives a connection its header, once. */
  async setHeaderCredential(connectionId: string, header: HeaderCredential): Promise<boolean> {
    if (!mayCarryKey(header.name)) throw new Error("That header cannot carry a key");
    return this.#setCredential(connectionId, { header });
  }

  async #setCredential(connectionId: string, credential: Credential): Promise<boolean> {
    const sealed = await this.#deps.encrypt(JSON.stringify(credential));
    return this.#rows(
      `UPDATE connections SET credential_ciphertext = ?, credential_iv = ?, updated_at = ?
       WHERE id = ? AND kind = 'connector' AND status = 'pending' AND credential_ciphertext IS NULL RETURNING id`,
      sealed.ciphertext, sealed.iv, new Date().toISOString(), connectionId,
    ).length > 0;
  }

  /** What goes with a connection when it is disconnected (its tools stay to be read) or removed. */
  forget(connectionId: string, removed: boolean): void {
    this.#sql.exec("DELETE FROM connector_grants WHERE connection_id = ?", connectionId);
    this.#sql.exec("DELETE FROM connector_remote_protocols WHERE connection_id = ?", connectionId);
    this.#sql.exec("DELETE FROM connector_sign_ins WHERE connection_id = ?", connectionId);
    this.#sql.exec("DELETE FROM connector_problems WHERE connection_id = ?", connectionId);
    if (!removed) return;
    this.#sql.exec("DELETE FROM connector_lost_sign_ins WHERE connection_id = ?", connectionId);
    this.#sql.exec("DELETE FROM connector_tools WHERE connection_id = ?", connectionId);
    this.#sql.exec("DELETE FROM connector_connections WHERE connection_id = ?", connectionId);
  }

  // ── Signing in ─────────────────────────────────────────────────────────────

  /** The client a connector's service knows us by; none when it was made for another origin or has ended. */
  async signInClient(connectorId: string, origin: string): Promise<{ client: OAuthClient; entered: boolean } | null> {
    const row = this.#rows(
      "SELECT * FROM connector_clients WHERE connector_id = ? AND origin = ? AND (expires_at IS NULL OR expires_at > ?)",
      connectorId, origin, Date.now() + CONNECT_MS,
    )[0];
    if (!row) return null;
    const client = JSON.parse(await this.#deps.decrypt(String(row.client_ciphertext), String(row.client_iv))) as OAuthClient;
    return { client, entered: row.entered === 1 };
  }

  async keepSignInClient(input: { connectorId: string; origin: string; client: OAuthClient; entered: boolean; expiresAt?: number }): Promise<void> {
    const sealed = await this.#deps.encrypt(JSON.stringify(input.client));
    this.#sql.exec(
      `INSERT OR REPLACE INTO connector_clients (connector_id, origin, entered, client_ciphertext, client_iv, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      input.connectorId, input.origin, input.entered ? 1 : 0, sealed.ciphertext, sealed.iv, input.expiresAt ?? null,
    );
  }

  /** Forgets a client its service no longer knows, unless another has taken its place; one a person typed in only when `entered`. */
  async dropSignInClient(connectorId: string, clientId: string, entered: boolean): Promise<void> {
    const row = this.#rows("SELECT * FROM connector_clients WHERE connector_id = ?", connectorId)[0];
    if (!row || (row.entered === 1 && !entered)) return;
    const { id } = JSON.parse(await this.#deps.decrypt(String(row.client_ciphertext), String(row.client_iv))) as OAuthClient;
    if (id === clientId) this.#sql.exec("DELETE FROM connector_clients WHERE connector_id = ? AND client_iv = ?", connectorId, row.client_iv!);
  }

  /** The client of a sign-in this connection began and never came back from, which may be why. */
  triedClient(connectionId: string): string | null {
    return (this.#rows("SELECT client_id FROM connector_sign_ins WHERE connection_id = ?", connectionId)[0]?.client_id as string | undefined) ?? null;
  }

  /** Keeps what the way back needs; a connection has one sign-in under way, the last begun. */
  async beginSignIn(connectionId: string, stateHash: string, signIn: SignIn): Promise<boolean> {
    return this.#beginSignIn(connectionId, stateHash, signIn, signIn.client.id, "oauth");
  }

  /** A catalogue sign-in under way: nothing is kept for it but its state, given once like any other's. */
  async beginCatalogueSignIn(connectionId: string, stateHash: string): Promise<boolean> {
    return this.#beginSignIn(connectionId, stateHash, {}, "catalogue", "catalogue");
  }

  async #beginSignIn(connectionId: string, stateHash: string, signIn: unknown, clientId: string, way: "oauth" | "catalogue"): Promise<boolean> {
    const sealed = await this.#deps.encrypt(JSON.stringify(signIn));
    if (!this.waiting(connectionId, way)) return false;
    this.#sql.exec("DELETE FROM connector_sign_ins WHERE expires_at <= ?", Date.now());
    this.#sql.exec(
      "INSERT OR REPLACE INTO connector_sign_ins (connection_id, state_hash, client_id, sealed_ciphertext, sealed_iv, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      connectionId, stateHash, clientId, sealed.ciphertext, sealed.iv, Date.now() + CONNECT_MS,
    );
    return true;
  }

  /** The sign-in a state belongs to, given once: whatever comes of it, the state is spent. */
  async takeSignIn(stateHash: string): Promise<{ view: ConnectionView; signIn: SignIn } | null> {
    const row = this.#rows("DELETE FROM connector_sign_ins WHERE state_hash = ? RETURNING *", stateHash)[0];
    if (!row || Number(row.expires_at) <= Date.now() || row.client_id === "catalogue") return null;
    const signIn = JSON.parse(await this.#deps.decrypt(String(row.sealed_ciphertext), String(row.sealed_iv))) as SignIn;
    const view = this.waiting(String(row.connection_id), "oauth");
    return view && { view, signIn };
  }

  /** The catalogue connection a state belongs to, given once. */
  takeCatalogueSignIn(stateHash: string): ConnectionView | null {
    const row = this.#rows("DELETE FROM connector_sign_ins WHERE state_hash = ? RETURNING *", stateHash)[0];
    if (!row || Number(row.expires_at) <= Date.now() || row.client_id !== "catalogue") return null;
    return this.waiting(String(row.connection_id), "catalogue");
  }

  /** Gives a catalogue connection the account it is pinned to and the session that serves it, once. */
  async setCatalogueSignedIn(connectionId: string, credential: CatalogueCredential, account?: { id: string; name: string }): Promise<boolean> {
    if (!(await this.#setCredential(connectionId, { catalogue: credential }))) return false;
    this.#sql.exec(
      "UPDATE connections SET external_account_id = ?, display_name = ? WHERE id = ?",
      account?.id ?? credential.connectedAccountId, account?.name ?? null, connectionId,
    );
    return true;
  }

  /**
   * Lets go of a catalogue connection's account at Composio. Read before the credential is wiped: what
   * runs before the first wait runs at once. Nothing is said when it fails; the account is unused then.
   */
  async releaseCatalogue(connectionId: string): Promise<void> {
    const row = this.#rows("SELECT credential_ciphertext, credential_iv FROM connections WHERE id = ?", connectionId)[0];
    const key = this.#deps.catalogueKey?.();
    if (!row?.credential_ciphertext || !row.credential_iv || !key) return;
    const held = JSON.parse(await this.#deps.decrypt(String(row.credential_ciphertext), String(row.credential_iv))) as Credential;
    if ("catalogue" in held) await catalogueForget(key, held.catalogue.connectedAccountId).catch(() => undefined);
  }

  /** Gives a connection its tokens, once, with the account and scopes they are for. */
  async setSignedIn(connectionId: string, { credential, scopes, account }: SignedIn): Promise<boolean> {
    if (!(await this.#setCredential(connectionId, { oauth: credential }))) return false;
    this.#sql.exec(
      "UPDATE connections SET scopes_json = ?, external_account_id = ?, display_name = ? WHERE id = ?",
      JSON.stringify(scopes), account?.id ?? null, account?.name ?? null, connectionId,
    );
    return true;
  }

  wantedScopes(connectorId: string): string[] {
    return this.#rows("SELECT scope FROM connector_wanted_scopes WHERE connector_id = ? ORDER BY rowid", connectorId).map((row) => String(row.scope));
  }

  /** Has the next sign-in at the connection's connector ask for these too, beside what this one has; false where nobody signs in. */
  wantScopes(connectionId: string, scopes: string[]): boolean {
    const connection = this.connection(connectionId);
    const connector = connection && this.connector(connection.connectorId);
    if (connector?.auth !== "oauth" || !scopes.length) return false;
    const wanted = this.wantedScopes(connector.id);
    for (const scope of [...connection!.scopes, ...scopes].filter((each) => !wanted.includes(each)).slice(0, WANTED_SCOPES_MAX - wanted.length)) {
      this.#sql.exec("INSERT OR IGNORE INTO connector_wanted_scopes (connector_id, scope) VALUES (?, ?)", connector.id, scope);
    }
    return true;
  }

  // ── Tools ──────────────────────────────────────────────────────────────────

  inventory(connectionId: string): ToolInventory | null {
    const row = this.#rows("SELECT revision, listed_at FROM connector_connections WHERE connection_id = ?", connectionId)[0];
    if (!row) return null;
    const tools = this.#rows(
      `SELECT t.*, a.alias FROM connector_tools t
       JOIN connector_tool_aliases a ON a.connection_id = t.connection_id AND a.tool = t.name AND a.digest = t.digest
       WHERE t.connection_id = ? ORDER BY t.position`,
      connectionId,
    );
    return {
      revision: Number(row.revision),
      listedAt: row.listed_at === null ? null : new Date(Number(row.listed_at)).toISOString(),
      tools: tools.map(toolFromRow),
    };
  }

  /**
   * What the server lists now. A new or changed definition is held: it is stored beside the
   * approved one, never over it. A tool no longer listed goes.
   */
  async recordListing(connectionId: string, definitions: ToolDefinition[], listedAt: number): Promise<ToolInventory | null> {
    const machineName = this.#rows(
      "SELECT n.machine_name FROM connector_connections k JOIN connectors n ON n.id = k.connector_id WHERE k.connection_id = ?",
      connectionId,
    )[0]?.machine_name as string | undefined;
    if (machineName === undefined) return null;
    const listed = await Promise.all(
      definitions.map(async (definition, position) => {
        const digest = await definitionDigest(definition);
        const aliases = await aliasCandidates({ connectionId, machineName, tool: definition.name, digest });
        return { name: definition.name, position, digest, json: JSON.stringify(definition), aliases };
      }),
    );
    this.#deps.storage().transactionSync(() => {
      const row = this.#rows("SELECT listed_at FROM connector_connections WHERE connection_id = ?", connectionId)[0];
      // Removed meanwhile, or a listing that began later is already in.
      if (!row || (row.listed_at !== null && Number(row.listed_at) > listedAt)) return;
      const before = new Map(
        this.#rows("SELECT name, digest FROM connector_tools WHERE connection_id = ?", connectionId).map((tool) => [tool.name, tool.digest]),
      );
      let moved = false;
      for (const tool of listed) {
        if (before.get(tool.name) !== tool.digest) moved = true;
        before.delete(tool.name);
        this.#allotAlias(connectionId, tool.name, tool.digest, tool.aliases);
        this.#sql.exec(
          `INSERT INTO connector_tools (connection_id, name, position, digest, definition_json) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(connection_id, name) DO UPDATE SET
             position = excluded.position, digest = excluded.digest, definition_json = excluded.definition_json`,
          connectionId, tool.name, tool.position, tool.digest, tool.json,
        );
      }
      for (const name of before.keys()) {
        moved = true;
        this.#sql.exec("DELETE FROM connector_tools WHERE connection_id = ? AND name = ?", connectionId, name);
      }
      this.#sql.exec(
        "UPDATE connector_connections SET listed_at = ?, revision = revision + ? WHERE connection_id = ?",
        listedAt, moved ? 1 : 0, connectionId,
      );
      this.#sql.exec("DELETE FROM connector_problems WHERE connection_id = ?", connectionId);
    });
    return this.inventory(connectionId);
  }

  /** The server gave no list when asked at `askedAt`; the first time since it last did is kept. */
  listingFailed(connectionId: string, message: string, askedAt: number): void {
    const inventory = this.inventory(connectionId);
    // Ended meanwhile, or a list asked for later is already in.
    if (!inventory || this.connection(connectionId)?.state === "disconnected" || Date.parse(inventory.listedAt ?? "") > askedAt) return;
    this.#sql.exec(
      `INSERT INTO connector_problems (connection_id, message, since) VALUES (?, ?, ?)
       ON CONFLICT(connection_id) DO UPDATE SET message = excluded.message`,
      connectionId, message, askedAt,
    );
  }

  /** Approves definitions as they were read at `revision`; the first approval connects the connection. */
  approve(connectionId: string, revision: number, digests: string[]): ApprovalOutcome {
    return this.#deps.storage().transactionSync((): ApprovalOutcome => {
      const inventory = this.inventory(connectionId);
      if (!inventory || this.connection(connectionId)?.state === "disconnected") return { refused: "not_found" };
      if (inventory.revision !== revision) return { refused: "revision_moved" };
      const listed = new Set(inventory.tools.map((tool) => tool.digest));
      if (!digests.every((digest) => listed.has(digest))) return { refused: "unknown_digest" };
      for (const digest of digests) {
        this.#sql.exec(
          `UPDATE connector_tools SET approved_digest = digest, approved_definition_json = definition_json
           WHERE connection_id = ? AND digest = ?`,
          connectionId, digest,
        );
      }
      if (digests.length > 0) {
        this.#sql.exec(
          "UPDATE connections SET status = 'connected', updated_at = ? WHERE id = ? AND status = 'pending'",
          new Date().toISOString(), connectionId,
        );
      }
      return { inventory: this.inventory(connectionId)! };
    });
  }

  /**
   * Takes approval back, by the digest a tool has now or the one that was approved: naming either, a changed tool is
   * refused its change too. A definition the tool had before is as good while nothing of the tool is approved, so
   * asking again answers the same. It leaves the grants to others as well, so approving the tool again gives it to
   * nobody else until it is granted again.
   */
  unapprove(connectionId: string, digests: string[]): UnapprovalOutcome {
    return this.#deps.storage().transactionSync((): UnapprovalOutcome => {
      if (!this.inventory(connectionId) || this.connection(connectionId)?.state === "disconnected") return { refused: "not_found" };
      const named = digests.map((digest) =>
        this.#rows(
          `SELECT a.tool AS name FROM connector_tool_aliases a
           LEFT JOIN connector_tools t ON t.connection_id = a.connection_id AND t.name = a.tool
           WHERE a.connection_id = ? AND a.digest = ? AND (t.approved_digest IS NULL OR a.digest IN (t.digest, t.approved_digest))`,
          connectionId, digest,
        ));
      if (named.some((tools) => tools.length === 0)) return { refused: "unknown_digest" };
      const ended = new Set(named.flat().map((tool) => String(tool.name)));
      for (const name of ended) {
        this.#sql.exec("UPDATE connector_tools SET approved_digest = NULL, approved_definition_json = NULL WHERE connection_id = ? AND name = ?", connectionId, name);
      }
      for (const row of this.#rows("SELECT rowid AS at, tools_json FROM connector_grants WHERE connection_id = ? AND tools_json IS NOT NULL", connectionId)) {
        const pins = JSON.parse(String(row.tools_json)) as ToolPin[];
        const left = pins.filter((pin) => !ended.has(pin.name));
        if (left.length < pins.length) this.#sql.exec("UPDATE connector_grants SET tools_json = ? WHERE rowid = ?", JSON.stringify(left), row.at!);
      }
      return { inventory: this.inventory(connectionId)! };
    });
  }

  // ── Grants ─────────────────────────────────────────────────────────────────

  grants(connectionId?: string): ConnectorGrant[] {
    return this.#rows(
      `SELECT g.*, c.owner_user_id FROM connector_grants g JOIN connections c ON c.id = g.connection_id AND c.status = 'connected'
       WHERE (? IS NULL OR g.connection_id = ?) ORDER BY g.connection_id, g.scope, g.scope_subject`,
      connectionId ?? null, connectionId ?? null,
    ).map(grantFromRow);
  }

  /** A page of what `grants` has for one connection, in the order they were first made. */
  listGrants(connectionId: string, after: number, limit: number): Page<ConnectorGrant> {
    const rows = this.#rows(
      `SELECT g.rowid AS at, g.*, c.owner_user_id FROM connector_grants g JOIN connections c ON c.id = g.connection_id AND c.status = 'connected'
       WHERE g.connection_id = ? AND g.rowid > ? ORDER BY g.rowid LIMIT ?`,
      connectionId, after, limit + 1,
    );
    return pageOf(rows, limit, grantFromRow);
  }

  /**
   * Gives a connection to a thread, a person, everyone or a published bot; again replaces. One that reaches anybody
   * but the connection's owner pins what it gives (all that is approved now, unless `tools` says
   * less), so a later approval by the owner widens nobody else's reach. A thread's grant only ever
   * counts for the owner's own threads (./reach.ts), so it follows their approvals.
   */
  grant(input: {
    connectionId: string;
    scope: ComputerGrantScope;
    subject: string;
    tools?: ToolPin[];
    grantedBy: string;
  }): GrantOutcome {
    const given = this.wouldGrant(input);
    if ("refused" in given) return given;
    const { connection, toOthers, pins } = given;
    const subject = input.scope === "everyone" ? "" : input.subject;
    if (input.scope !== "everyone" && !subject) throw new Error(`A ${input.scope} grant needs its subject`);
    const now = new Date().toISOString();
    this.#sql.exec(
      `INSERT INTO connector_grants (connection_id, scope, scope_subject, tools_json, scopes_json, granted_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connection_id, scope, scope_subject) DO UPDATE SET
         tools_json = excluded.tools_json, scopes_json = excluded.scopes_json,
         granted_by = excluded.granted_by, updated_at = excluded.updated_at`,
      input.connectionId, input.scope, subject,
      toOthers ? JSON.stringify(pins) : null, toOthers ? JSON.stringify(connection.scopes) : null,
      input.grantedBy, now, now,
    );
    return { grant: this.grants(input.connectionId).find((grant) => grant.scope === input.scope && grant.subject === subject)! };
  }

  /** What `grant` would give, or why it would give nothing. Writes nothing. */
  wouldGrant(input: { connectionId: string; scope: ComputerGrantScope; subject: string; tools?: ToolPin[] }): Extract<GrantOutcome, { refused: unknown }> | { connection: ConnectorConnection; toOthers: boolean; pins: ToolPin[] } {
    const connection = this.connection(input.connectionId);
    if (!connection) return { refused: "not_found" };
    if (connection.state !== "connected") return { refused: "not_connected" };
    const toOthers = input.scope !== "session" && !(input.scope === "user" && input.subject === connection.ownerUserId);
    const approved = this.inventory(input.connectionId)!.tools.filter((tool) => tool.state === "approved");
    if (toOthers && approved.length === 0) return { refused: "no_approved_tools" };
    const pins = (input.tools ?? approved).map(({ name, digest }) => ({ name, digest }));
    if (toOthers && !pins.every((pin) => approved.some((tool) => tool.name === pin.name && tool.digest === pin.digest))) {
      return { refused: "tool_not_approved" };
    }
    return { connection, toOthers, pins };
  }

  revoke(connectionId: string, scope: ComputerGrantScope, subject: string): boolean {
    return this.#rows(
      "DELETE FROM connector_grants WHERE connection_id = ? AND scope = ? AND scope_subject = ? RETURNING connection_id",
      connectionId, scope, scope === "everyone" ? "" : subject,
    ).length > 0;
  }

  // ── Use, by a session ──────────────────────────────────────────────────────

  /** The tools a session may call now, and the connections whose tools it is time to list again. */
  offered(audience: ComputerGrantAudience): { tools: OfferedTool[]; stale: string[] } {
    const tools: OfferedTool[] = [];
    const stale: string[] = [];
    for (const [connectionId, grant] of grantsInReach(this.grants(), audience)) {
      const connection = this.connection(connectionId)!;
      const connector = this.connector(connection.connectorId)!;
      if (!this.#listedLately(connectionId)) stale.push(connectionId);
      for (const tool of this.inventory(connectionId)!.tools) {
        if (tool.state !== "approved" || !gives(grant, tool, connection.scopes)) continue;
        tools.push({
          alias: tool.alias,
          connectorName: connector.name,
          accountLabel: connection.account?.name ?? connection.label,
          definition: tool.definition,
        });
      }
    }
    return { tools, stale };
  }

  /** Judges one call and writes it down, unless its tools must be listed first. Admitted, it holds a lease until `endCall`. */
  beginCall(audience: ComputerGrantAudience, alias: string, note: CallNote): CallAdmission {
    const admission = this.#judge(audience, alias);
    return "stale" in admission ? admission : this.#written(audience, alias, note, admission);
  }

  /** The same after an attempt to list the tools: ones still listed too long ago are a refusal. */
  beginCallListed(audience: ComputerGrantAudience, alias: string, note: CallNote): CallJudgement {
    const admission = this.#judge(audience, alias);
    return this.#written(audience, alias, note, "stale" in admission ? { refused: "tool_not_checked", connectorName: admission.connectorName } : admission);
  }

  #written(audience: ComputerGrantAudience, alias: string, note: CallNote, answer: CallJudgement): CallJudgement {
    const now = Date.now();
    this.#sql.exec("DELETE FROM connector_calls WHERE at < ?", now - AUDIT_MS);
    this.#sql.exec(
      `INSERT INTO connector_calls (id, at, session, subject, alias, connector_id, connection_id, tool, digest, outcome, argument_bytes, ended_at, request_id)
       SELECT ?, ?, ?, ?, ?, k.connector_id, a.connection_id, a.tool, a.digest, ?, ?, ?, ?
       FROM (SELECT 1) LEFT JOIN connector_tool_aliases a ON a.alias = ? LEFT JOIN connector_connections k ON k.connection_id = a.connection_id`,
      "admitted" in answer ? answer.admitted.lease : crypto.randomUUID(),
      now, audience.sessionId ?? audience.sessionKey, audience.ownerId, alias.slice(0, 200),
      "refused" in answer ? answer.refused : "under_way", note.argumentBytes, "refused" in answer ? now : null, note.requestId, alias,
    );
    return answer;
  }

  #judge(audience: ComputerGrantAudience, alias: string): CallAdmission {
    const meant = this.#rows("SELECT connection_id, tool, digest FROM connector_tool_aliases WHERE alias = ?", alias)[0];
    const connectionId = String(meant?.connection_id ?? "");
    const grant = grantsInReach(this.grants(connectionId), audience).get(connectionId);
    if (!meant || !grant) return { refused: "tool_not_available" };
    const pin = { name: String(meant.tool), digest: String(meant.digest) };
    const connection = this.connection(connectionId)!;
    if (!gives(grant, pin, connection.scopes)) return { refused: "tool_not_available" };
    const connector = this.connector(connection.connectorId)!;
    if (!this.#listedLately(connectionId)) return { stale: connectionId, connectorName: connector.name };
    const tool = this.inventory(connectionId)!.tools.find((candidate) => candidate.name === pin.name);
    // Nothing of it is approved: it was taken back or is gone, which is not a change somebody is to approve.
    if (!tool || (tool.state === "held" && !tool.previous)) return { refused: "tool_not_available" };
    if (tool.digest !== pin.digest || tool.state !== "approved") {
      return { refused: "tool_changed", connectorName: connector.name };
    }
    const now = Date.now();
    for (const [lease, held] of this.#leases) if (held.until <= now) this.#leases.delete(lease);
    const held = [...this.#leases.values()];
    if (
      held.filter((lease) => lease.thread === audience.sessionKey).length >= CALLS_PER_SESSION ||
      held.filter((lease) => lease.connectionId === connectionId).length >= CALLS_PER_CONNECTION
    ) {
      return { refused: "too_many_calls", connectorName: connector.name };
    }
    const lease = crypto.randomUUID();
    this.#leases.set(lease, { connectionId, thread: audience.sessionKey, until: now + LEASE_MS });
    return {
      admitted: { lease, connectionId, connectorName: connector.name, accountLabel: connection.label, url: connector.url, tool: tool.definition, digest: tool.digest },
    };
  }

  endCall(lease: string, { outcome, answerBytes }: CallEnd): void {
    this.#leases.delete(lease);
    this.#sql.exec("UPDATE connector_calls SET outcome = ?, answer_bytes = ?, ended_at = ? WHERE id = ?", outcome, answerBytes, Date.now(), lease);
  }

  /** How to reach a connection's server, for one thread (or "", for listing its tools). */
  async remoteAccess(connectionId: string, thread: string): Promise<RemoteAccess | null> {
    const row = this.#rows(
      `SELECT n.url FROM connector_connections k
       JOIN connections c ON c.id = k.connection_id AND c.status != 'disconnected'
       JOIN connectors n ON n.id = k.connector_id WHERE k.connection_id = ?`,
      connectionId,
    )[0];
    if (!row) return null;
    const known = this.#rows(
      `SELECT version, session_id FROM connector_remote_protocols
       WHERE connection_id = ? AND (thread = ? OR session_id IS NULL) AND updated_at > ? ORDER BY thread = ? DESC LIMIT 1`,
      connectionId, thread, Date.now() - REMOTE_SESSION_MS, thread,
    )[0];
    const held = await this.#credential(connectionId);
    if (held && "catalogue" in held) {
      const key = this.#deps.catalogueKey?.();
      return {
        url: held.catalogue.mcpUrl,
        ...(key ? { credential: { name: "x-api-key", value: key } } : {}),
        ...(known ? { protocol: { version: String(known.version), ...(known.session_id ? { sessionId: String(known.session_id) } : {}) } } : {}),
      };
    }
    let credential = held && "header" in held ? held.header : undefined;
    if (held && "oauth" in held) {
      let { oauth } = held;
      if (oauth.refreshToken && oauth.expiresAt && oauth.expiresAt < Date.now() + RENEW_BEFORE_MS) {
        // What cannot be renewed now is sent as it is: the server's refusal of it decides (`renewed`).
        oauth = (await this.#renew(connectionId).catch(() => null)) ?? oauth;
      }
      credential = bearer(oauth.accessToken);
    }
    return {
      url: String(row.url),
      ...(credential ? { credential } : {}),
      ...(known ? { protocol: { version: String(known.version), ...(known.session_id ? { sessionId: String(known.session_id) } : {}) } } : {}),
    };
  }

  /**
   * Another credential for a connection whose server refused this one, or null when there is none to
   * try. A sign-in that cannot be renewed is over: its connection is disconnected, for its owner to
   * connect again.
   */
  async renewed(connectionId: string, refused: HeaderCredential): Promise<HeaderCredential | null> {
    const held = await this.#credential(connectionId);
    if (!held || !("oauth" in held)) return null;
    const now = bearer(held.oauth.accessToken);
    // Renewed for somebody else since this one was read.
    if (now.value !== refused.value) return now;
    const renewal = await this.#renew(connectionId).catch(() => "later" as const);
    if (renewal === "later") return null;
    if (renewal) return bearer(renewal.accessToken);
    if (this.connection(connectionId)?.hasCredential) {
      this.#sql.exec("INSERT OR IGNORE INTO connector_lost_sign_ins (connection_id) VALUES (?)", connectionId);
      this.#deps.disconnect(connectionId);
    }
    return null;
  }

  #renew(connectionId: string): Promise<OAuthCredential | null> {
    let renewal = this.#renewing.get(connectionId);
    if (!renewal) {
      renewal = this.#renewNow(connectionId).finally(() => this.#renewing.delete(connectionId));
      this.#renewing.set(connectionId, renewal);
    }
    return renewal;
  }

  /** The new tokens, stored; null when the service says there will be none. Throws when it may give them later. */
  async #renewNow(connectionId: string): Promise<OAuthCredential | null> {
    const held = await this.#credential(connectionId);
    if (!held || !("oauth" in held)) return null;
    const { refreshToken } = held.oauth;
    if (!refreshToken) return null;
    const renewAt = (tokenEndpoint: string) =>
      renewTokens({ ...held.oauth, refreshToken, tokenEndpoint }).catch((error: Error) => {
        if (noTokensThere(error)) return { none: error };
        throw error;
      });
    let answer = await renewAt(held.oauth.tokenEndpoint);
    if ("none" in answer) {
      const now = await this.#tokenEndpointNow(connectionId);
      if (now !== held.oauth.tokenEndpoint) answer = await renewAt(now);
    }
    if ("none" in answer) {
      // A refusal that gives no reason may be a proxy's, or a bad minute's.
      if (answer.none instanceof NoTokensThere && answer.none.unexplained) throw answer.none;
      return null;
    }
    if ("refused" in answer) {
      if (REFUSED_FOR_GOOD.includes(answer.refused)) return null;
      throw new Error(`Renewing was refused: ${answer.refused}`);
    }
    const sealed = await this.#deps.encrypt(JSON.stringify({ oauth: answer.credential } satisfies Credential));
    const kept = this.#rows(
      `UPDATE connections SET credential_ciphertext = ?, credential_iv = ?, scopes_json = coalesce(?, scopes_json)
       WHERE id = ? AND credential_ciphertext IS NOT NULL RETURNING id`,
      sealed.ciphertext, sealed.iv, answer.scopes ? JSON.stringify(answer.scopes) : null, connectionId,
    );
    if (!kept.length) throw new Error("The connection was disconnected meanwhile");
    // On disk before anybody uses it: the service may already have ended the pair it replaces.
    await this.#deps.storage().sync();
    return answer.credential;
  }

  /** Where the connector's own service gives tokens now. Throws when it does not say. */
  async #tokenEndpointNow(connectionId: string): Promise<string> {
    const { url, issuer } = this.connector(this.connection(connectionId)?.connectorId ?? "") ?? {};
    const service = url && issuer ? await discoverSignIn(url, (await challengeOf(url)) ?? "", issuer) : null;
    if (!service) throw new Error("The server does not say where it signs people in now");
    return service.tokenEndpoint;
  }

  async #credential(connectionId: string): Promise<Credential | null> {
    const row = this.#rows("SELECT credential_ciphertext, credential_iv FROM connections WHERE id = ?", connectionId)[0];
    if (!row?.credential_ciphertext || !row.credential_iv) return null;
    return JSON.parse(await this.#deps.decrypt(String(row.credential_ciphertext), String(row.credential_iv))) as Credential;
  }

  rememberProtocol(connectionId: string, thread: string, protocol: RemoteProtocol): void {
    this.#sql.exec("DELETE FROM connector_remote_protocols WHERE updated_at <= ?", Date.now() - REMOTE_SESSION_MS);
    this.#sql.exec(
      `INSERT OR REPLACE INTO connector_remote_protocols (connection_id, thread, version, session_id, updated_at) VALUES (?, ?, ?, ?, ?)`,
      connectionId, thread, protocol.version, protocol.sessionId ?? null, Date.now(),
    );
  }

  // ── Rows ───────────────────────────────────────────────────────────────────

  get #sql(): SqlStorage {
    return this.#deps.storage().sql;
  }

  #rows(query: string, ...bindings: SqlStorageValue[]): Row[] {
    return this.#sql.exec<Row>(query, ...bindings).toArray();
  }

  #listedLately(connectionId: string): boolean {
    const at = this.#rows("SELECT listed_at FROM connector_connections WHERE connection_id = ?", connectionId)[0]?.listed_at;
    return typeof at === "number" && at > Date.now() - LISTING_TRUSTED_MS;
  }

  #freeMachineName(name: string): string {
    const stem = nameStem(name).toLowerCase().slice(0, MACHINE_NAME_MAX).replace(/_+$/, "") || "connector";
    for (let n = 1; ; n += 1) {
      const candidate = n === 1 ? stem : `${stem}_${n}`;
      if (this.#rows("SELECT 1 FROM connectors WHERE machine_name = ?", candidate).length === 0) return candidate;
    }
  }

  #allotAlias(connectionId: string, tool: string, digest: string, candidates: string[]): void {
    if (this.#rows("SELECT 1 FROM connector_tool_aliases WHERE connection_id = ? AND tool = ? AND digest = ?", connectionId, tool, digest).length) return;
    const free = candidates.find((alias) => this.#rows("SELECT 1 FROM connector_tool_aliases WHERE alias = ?", alias).length === 0);
    if (!free) throw new Error("No alias is free for a tool");
    this.#sql.exec("INSERT INTO connector_tool_aliases (alias, connection_id, tool, digest) VALUES (?, ?, ?, ?)", free, connectionId, tool, digest);
  }
}

/** The store as a caller outside its object sees it. */
export type RemoteConnectorStore = {
  [K in keyof ConnectorStore]: ConnectorStore[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};

function connectorFromRow(row: Row): Connector {
  return {
    id: String(row.id),
    name: String(row.name),
    machineName: String(row.machine_name),
    url: String(row.url),
    auth: row.auth as ConnectorAuth,
    ...(row.issuer ? { issuer: String(row.issuer) } : {}),
    addedBy: String(row.added_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function connectionFromRow(row: Row): ConnectorConnection {
  const state = (row.status === "pending" && row.listed_at !== null ? "review" : row.status) as ConnectorConnectionState;
  return {
    id: String(row.id),
    connectorId: String(row.connector_id),
    ownerUserId: String(row.owner_user_id),
    label: String(row.label),
    ...(row.external_account_id
      ? { account: { id: String(row.external_account_id), name: String(row.display_name ?? row.external_account_id) } }
      : {}),
    scopes: JSON.parse(String(row.scopes_json)) as string[],
    state,
    hasCredential: row.credential_ciphertext !== null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function toolFromRow(row: Row): ReviewedTool {
  const approved = row.approved_digest === row.digest;
  return {
    name: String(row.name),
    alias: String(row.alias),
    digest: String(row.digest),
    definition: JSON.parse(String(row.definition_json)) as ToolDefinition,
    state: approved ? "approved" : "held",
    ...(!approved && row.approved_digest
      ? { previous: { digest: String(row.approved_digest), definition: JSON.parse(String(row.approved_definition_json)) as ToolDefinition } }
      : {}),
  };
}

function grantFromRow(row: Row): ConnectorGrant {
  return {
    connectionId: String(row.connection_id),
    ownerUserId: String(row.owner_user_id),
    scope: row.scope as ComputerGrantScope,
    subject: String(row.scope_subject),
    ...(row.tools_json ? { tools: JSON.parse(String(row.tools_json)) as ToolPin[] } : {}),
    ...(row.scopes_json ? { scopes: JSON.parse(String(row.scopes_json)) as string[] } : {}),
    grantedBy: String(row.granted_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
