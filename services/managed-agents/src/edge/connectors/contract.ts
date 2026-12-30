/**
 * Connectors (design 032): a remote MCP server the organization added, the accounts people
 * connected at it, the tools they reviewed, and who may use them.
 */

import type { ComputerGrantScope } from "../../protocol.js";

/** `catalogue`: one of the ready-made services, signed in to through Composio (./catalogue.ts). */
export type ConnectorAuth = "none" | "header" | "oauth" | "catalogue";

export interface Connector {
  /** `cn_…`. Fixed, like the address, the issuer, the auth kind and the machine name. */
  id: string;
  /** What people read; the one field that can be edited. */
  name: string;
  /** Short, unique in the organization, and part of every tool's alias. */
  machineName: string;
  url: string;
  auth: ConnectorAuth;
  issuer?: string;
  addedBy: string;
  createdAt: string;
  updatedAt: string;
}

/** `review`: signed in, its tools listed and none approved yet. */
export type ConnectorConnectionState = "pending" | "review" | "connected" | "disconnected";

export interface ConnectorConnection {
  id: string;
  connectorId: string;
  ownerUserId: string;
  label: string;
  account?: { id: string; name: string };
  scopes: string[];
  state: ConnectorConnectionState;
  /** Its account's credential is held. */
  hasCredential: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A tool as its server defines it: every field, whatever it is. */
export type ToolDefinition = { name: string } & Record<string, unknown>;

/** One definition of one tool, which is what a person approves and a grant to others names. */
export interface ToolPin {
  name: string;
  digest: string;
}

export interface ReviewedTool extends ToolPin {
  alias: string;
  definition: ToolDefinition;
  state: "approved" | "held";
  /** For a held change: the definition approved before it. */
  previous?: { digest: string; definition: ToolDefinition };
}

export interface ToolInventory {
  /** Moves whenever a tool is added, changed or removed; an approval names the one it was read at. */
  revision: number;
  /** When the server was last asked; null before the first time. */
  listedAt: string | null;
  tools: ReviewedTool[];
}

export interface ConnectorGrant {
  connectionId: string;
  /** Whose the connection is now. */
  ownerUserId: string;
  scope: ComputerGrantScope;
  /** A session's id or key, a person's id, or "" for everyone. */
  subject: string;
  /** What a grant to others than the connection's owner gives. Absent on the owner's own, which follow their approvals. */
  tools?: ToolPin[];
  /** The provider scopes the connection had when a grant to others was made. */
  scopes?: string[];
  grantedBy: string;
  createdAt: string;
  updatedAt: string;
}

/** A create sent with a retry key: the same caller's repeat within a day finds what the first one made. */
export interface RetryKey {
  /** The operation and who asked. */
  caller: string;
  key: string;
  /** Digest of what was asked, since a key belongs to one request. */
  body: string;
}

/** How a remote server is spoken to: requests on their own (2026-07-28), or through a session. */
export interface RemoteProtocol {
  version: string;
  /** The older protocol's session, when the server gave one. */
  sessionId?: string;
}

/** The header a person entered. It leaves the store only for the call that carries it. */
export interface HeaderCredential {
  name: string;
  value: string;
}

/** A tool as a session is offered it. */
export interface OfferedTool {
  alias: string;
  connectorName: string;
  accountLabel: string;
  definition: ToolDefinition;
}

export type CallRefusal =
  /** No such alias, or not granted to this session: one answer, so an alias says nothing by itself. */
  | "tool_not_available"
  /** The server's definition is no longer the one approved, or granted. */
  | "tool_changed"
  /** The tools were last listed too long ago, and could not be listed again. */
  | "tool_not_checked"
  | "too_many_calls";

/** What the audit keeps of a call as it arrives. */
export interface CallNote {
  requestId: string | null;
  argumentBytes: number;
}

/** How an admitted call ended: `answered`, or why not. `under_way` stays when nobody could say. */
export interface CallEnd {
  outcome: "answered" | "tool_error" | "failed" | CallRefusal | RemoteTrouble;
  answerBytes: number;
}

export interface CallTarget {
  lease: string;
  connectionId: string;
  connectorName: string;
  accountLabel: string;
  url: string;
  tool: ToolDefinition;
  digest: string;
}

export type CallJudgement = { admitted: CallTarget } | { refused: CallRefusal; connectorName?: string };

export type CallAdmission =
  | CallJudgement
  /** The tools must be listed again before this call can be judged. */
  | { stale: string; connectorName: string };

export type RemoteTrouble = "unreachable" | "address_refused" | "sign_in_refused" | "not_mcp" | "too_large" | "cut_off";

/** What listing a connection's tools, or calling one, needs of the store. */
export interface RemoteAccess {
  url: string;
  credential?: HeaderCredential;
  protocol?: RemoteProtocol;
}
