/**
 * Connectors, their connections, reviewed tools and grants (design 032 §3), in the organization's
 * Account object beside the connections people have at built-in services. A connector's connection
 * is a row of `connections` (kind `connector`) and what only it has, here; so its credential is
 * sealed, and its owner moves, as every other connection's.
 *
 * Handed out over RPC by `AccountDurableObject.connectors()`. Who may call what is the caller's check.
 */

import { RpcTarget } from "cloudflare:workers";

import type { ComputerGrantScope } from "../../protocol.js";
import type { ComputerGrantAudience } from "../computer-grants.js";
import type {
  CallAdmission,
  Connector,
  ConnectorAuth,
  ConnectorConnection,
  ConnectorConnectionState,
  ConnectorGrant,
  HeaderCredential,
  OfferedTool,
  RemoteAccess,
  RemoteProtocol,
  ReviewedTool,
  ToolDefinition,
  ToolInventory,
  ToolPin,
} from "./contract.js";
import { aliasCandidates, definitionDigest, nameStem } from "./definition.js";
import { mayCarryKey } from "./network.js";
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
  `);
}

export interface ConnectorStoreDeps {
  storage: () => DurableObjectStorage;
  encrypt: (value: string) => Promise<{ ciphertext: string; iv: string }>;
  decrypt: (ciphertext: string, iv: string) => Promise<string>;
}

export type ApprovalOutcome = { inventory: ToolInventory } | { refused: "not_found" | "revision_moved" | "unknown_digest" };
export type GrantOutcome = { grant: ConnectorGrant } | { refused: "not_found" | "not_connected" | "tool_not_approved" };

const opaque = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;

export class ConnectorStore extends RpcTarget {
  readonly #deps: ConnectorStoreDeps;
  /** Calls under way. Memory only: an object that restarts has none it could still bound. */
  readonly #leases = new Map<string, { connectionId: string; thread: string; until: number }>();

  constructor(deps: ConnectorStoreDeps) {
    super();
    this.#deps = deps;
  }

  // ── Connectors ─────────────────────────────────────────────────────────────

  createConnector(input: { name: string; url: string; auth: ConnectorAuth; issuer?: string; addedBy: string }): Connector {
    const id = opaque("cn");
    const now = new Date().toISOString();
    this.#sql.exec(
      `INSERT INTO connectors (id, name, machine_name, url, auth, issuer, added_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.name, this.#freeMachineName(input.name), input.url, input.auth, input.issuer ?? null, input.addedBy, now, now,
    );
    return this.connector(id)!;
  }

  connector(id: string): Connector | null {
    const row = this.#rows("SELECT * FROM connectors WHERE id = ?", id)[0];
    return row ? connectorFromRow(row) : null;
  }

  // ── Connections ────────────────────────────────────────────────────────────

  createConnection(input: { connectorId: string; ownerUserId: string; label: string }): ConnectorConnection | null {
    if (!this.connector(input.connectorId)) return null;
    const id = opaque("con");
    const now = new Date().toISOString();
    this.#deps.storage().transactionSync(() => {
      this.#sql.exec(
        `INSERT INTO connections (id, kind, provider, label, owner_user_id, agent_id, alias, scopes_json, status, created_at, updated_at)
         VALUES (?, 'connector', 'connector', ?, ?, '', '', '[]', 'pending', ?, ?)`,
        id, input.label, input.ownerUserId, now, now,
      );
      this.#sql.exec("INSERT INTO connector_connections (connection_id, connector_id) VALUES (?, ?)", id, input.connectorId);
    });
    return this.connection(id);
  }

  connection(id: string): ConnectorConnection | null {
    const row = this.#rows(
      `SELECT c.*, k.connector_id, k.listed_at FROM connector_connections k
       JOIN connections c ON c.id = k.connection_id WHERE k.connection_id = ?`,
      id,
    )[0];
    return row ? connectionFromRow(row) : null;
  }

  async setHeaderCredential(connectionId: string, header: HeaderCredential): Promise<boolean> {
    if (!mayCarryKey(header.name)) throw new Error("That header cannot carry a key");
    const sealed = await this.#deps.encrypt(JSON.stringify({ header }));
    return this.#rows(
      `UPDATE connections SET credential_ciphertext = ?, credential_iv = ?, updated_at = ?
       WHERE id = ? AND kind = 'connector' AND status != 'disconnected' RETURNING id`,
      sealed.ciphertext, sealed.iv, new Date().toISOString(), connectionId,
    ).length > 0;
  }

  /** What goes with a connection when it is disconnected (its tools stay to be read) or removed. */
  forget(connectionId: string, removed: boolean): void {
    this.#sql.exec("DELETE FROM connector_grants WHERE connection_id = ?", connectionId);
    this.#sql.exec("DELETE FROM connector_remote_protocols WHERE connection_id = ?", connectionId);
    if (!removed) return;
    this.#sql.exec("DELETE FROM connector_tools WHERE connection_id = ?", connectionId);
    this.#sql.exec("DELETE FROM connector_connections WHERE connection_id = ?", connectionId);
  }

  // ── Tools ──────────────────────────────────────────────────────────────────

  inventory(connectionId: string): ToolInventory | null {
    const row = this.#rows("SELECT revision FROM connector_connections WHERE connection_id = ?", connectionId)[0];
    if (!row) return null;
    const tools = this.#rows(
      `SELECT t.*, a.alias FROM connector_tools t
       JOIN connector_tool_aliases a ON a.connection_id = t.connection_id AND a.tool = t.name AND a.digest = t.digest
       WHERE t.connection_id = ? ORDER BY t.position`,
      connectionId,
    );
    return { revision: Number(row.revision), tools: tools.map(toolFromRow) };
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
    });
    return this.inventory(connectionId);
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

  // ── Grants ─────────────────────────────────────────────────────────────────

  grants(connectionId?: string): ConnectorGrant[] {
    return this.#rows(
      `SELECT g.* FROM connector_grants g JOIN connections c ON c.id = g.connection_id AND c.status = 'connected'
       WHERE (? IS NULL OR g.connection_id = ?) ORDER BY g.connection_id, g.scope, g.scope_subject`,
      connectionId ?? null, connectionId ?? null,
    ).map(grantFromRow);
  }

  /**
   * Gives a connection to a thread, a person, everyone or a published bot; again replaces. One to
   * everyone or to a bot pins what it gives (all that is approved now, unless `tools` says less),
   * so a later approval by the connection's owner widens nobody else's reach.
   */
  grant(input: {
    connectionId: string;
    scope: ComputerGrantScope;
    subject: string;
    tools?: ToolPin[];
    grantedBy: string;
  }): GrantOutcome {
    const connection = this.connection(input.connectionId);
    if (!connection) return { refused: "not_found" };
    if (connection.state !== "connected") return { refused: "not_connected" };
    const toOthers = input.scope === "everyone" || input.scope === "bot";
    const subject = input.scope === "everyone" ? "" : input.subject;
    if (input.scope !== "everyone" && !subject) throw new Error(`A ${input.scope} grant needs its subject`);
    const approved = this.inventory(input.connectionId)!.tools.filter((tool) => tool.state === "approved");
    const pins = (input.tools ?? approved).map(({ name, digest }) => ({ name, digest }));
    if (toOthers && !pins.every((pin) => approved.some((tool) => tool.name === pin.name && tool.digest === pin.digest))) {
      return { refused: "tool_not_approved" };
    }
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
        if (tool.state !== "approved" || !gives(grant, tool)) continue;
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

  /** Judges one call. Admitted, it holds a lease until `endCall`. */
  beginCall(audience: ComputerGrantAudience, alias: string): CallAdmission {
    const meant = this.#rows("SELECT connection_id, tool, digest FROM connector_tool_aliases WHERE alias = ?", alias)[0];
    const connectionId = String(meant?.connection_id ?? "");
    const grant = grantsInReach(this.grants(connectionId), audience).get(connectionId);
    if (!meant || !grant) return { refused: "tool_not_available" };
    const pin = { name: String(meant.tool), digest: String(meant.digest) };
    if (!gives(grant, pin)) return { refused: "tool_not_available" };
    const connector = this.connector(this.connection(connectionId)!.connectorId)!;
    if (!this.#listedLately(connectionId)) return { stale: connectionId };
    const tool = this.inventory(connectionId)!.tools.find((candidate) => candidate.name === pin.name);
    if (tool?.digest !== pin.digest || tool.state !== "approved") {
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
      admitted: { lease, connectionId, connectorName: connector.name, url: connector.url, tool: tool.definition, digest: tool.digest },
    };
  }

  endCall(lease: string): void {
    this.#leases.delete(lease);
  }

  /** How to reach a connection's server, for one thread (or "", for listing its tools). */
  async remoteAccess(connectionId: string, thread: string): Promise<RemoteAccess | null> {
    const row = this.#rows(
      `SELECT n.url, c.credential_ciphertext, c.credential_iv FROM connector_connections k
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
    const credential = row.credential_ciphertext && row.credential_iv
      ? (JSON.parse(await this.#deps.decrypt(String(row.credential_ciphertext), String(row.credential_iv))) as { header: HeaderCredential }).header
      : undefined;
    return {
      url: String(row.url),
      ...(credential ? { credential } : {}),
      ...(known ? { protocol: { version: String(known.version), ...(known.session_id ? { sessionId: String(known.session_id) } : {}) } } : {}),
    };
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
    scope: row.scope as ComputerGrantScope,
    subject: String(row.scope_subject),
    ...(row.tools_json ? { tools: JSON.parse(String(row.tools_json)) as ToolPin[] } : {}),
    ...(row.scopes_json ? { scopes: JSON.parse(String(row.scopes_json)) as string[] } : {}),
    grantedBy: String(row.granted_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
