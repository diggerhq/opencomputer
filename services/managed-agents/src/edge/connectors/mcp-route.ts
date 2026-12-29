/**
 * `/v1/mcp` (design 032 §4): the connectors' tools a session may use, as one MCP server. A session's
 * key opens it and nothing else does. It lists tools and calls them, and keeps no state of its own,
 * so it speaks the protocol of 2026-07-28 and, to a client that starts with `initialize`, the ones
 * before it, without a session.
 *
 * What a session may call is judged here on every call, by the store: that a machine lists only
 * these tools, or adds only this key, is a convenience.
 */

import type { RequestIdentity } from "../auth.js";
import type { ComputerGrantAudience } from "../computer-grants.js";
import type { ConnectionCall } from "../connection-use.js";
import { problem } from "../http.js";
import type { CallAdmission, CallEnd, CallJudgement, CallNote, CallRefusal, HeaderCredential, OfferedTool, RemoteAccess, RemoteProtocol, ToolDefinition, ToolInventory } from "./contract.js";
import { readHeaderValue, withoutMarks } from "./mirrored-headers.js";
import { challengeParameter, scopesIn } from "./oauth.js";
import { MODERN_VERSION, RemoteFailure, RemoteServer, SESSION_VERSIONS, type RpcError, type RpcMessage } from "./remote.js";

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/**
 * Below what the harnesses give a call, so that the model reads that it may have been carried out: 5 minutes, set for
 * Codex as `tool_timeout_sec` in computer/src/runner/harness/codex/harness.ts. Change them together.
 */
const CALL_MS = 4 * 60_000;
/** Below the 100 s after which a proxy gives up on a silent response. */
const KEEPALIVE_MS = 15_000;
const LIST_TTL_MS = 60_000;
/** Longer than this and the machine leaves the text out. */
const INSTRUCTIONS_MAX = 2_000;
const INSTRUCTIONS_END = ". Search for a service's name to find its tools.";
const SOURCE_MAX = 80;
const SERVER_INFO = { name: "opencomputer-connectors", title: "OpenComputer connectors", version: "1.0.0" };
const VERSIONS = [MODERN_VERSION, ...SESSION_VERSIONS];

/** What the route needs of the organization's connector store (./store.ts). */
export interface SessionConnectors {
  offered(audience: ComputerGrantAudience): Promise<{ tools: OfferedTool[]; stale: string[] }>;
  beginCall(audience: ComputerGrantAudience, alias: string, note: CallNote): Promise<CallAdmission>;
  beginCallListed(audience: ComputerGrantAudience, alias: string, note: CallNote): Promise<CallJudgement>;
  endCall(lease: string, end: CallEnd): Promise<void>;
  remoteAccess(connectionId: string, thread: string): Promise<RemoteAccess | null>;
  rememberProtocol(connectionId: string, thread: string, protocol: RemoteProtocol): Promise<void>;
  renewed(connectionId: string, refused: HeaderCredential): Promise<HeaderCredential | null>;
  wantScopes(connectionId: string, scopes: string[]): Promise<boolean>;
  recordListing(connectionId: string, definitions: ToolDefinition[], listedAt: number): Promise<ToolInventory | null>;
  listingFailed(connectionId: string, message: string, askedAt: number): Promise<void>;
}

export interface McpRouteDeps {
  connectors: SessionConnectors;
  audience: () => Promise<ComputerGrantAudience | null>;
  /** Hears of each call a server answered well (../connection-use.ts). It never rejects. */
  succeeded: (call: ConnectionCall) => Promise<void>;
  waitUntil: (promise: Promise<unknown>) => void;
}

export async function handleMcpRoute(request: Request, identity: RequestIdentity, deps: McpRouteDeps): Promise<Response> {
  // No page in a browser holds a session's key, so one that calls is not to be trusted with it.
  if (request.headers.has("origin")) return problem(403, "origin_forbidden", "This route is not for browsers");
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  const audience = identity.principal === "computer" && identity.sessionKey ? await deps.audience() : null;
  if (!audience) return problem(403, "session_key_required", "Only a running session's key can use connectors' tools");

  const text = await boundedText(request);
  if (text === null) return failure(null, { code: -32600, message: "The request is too large" }, 413);
  let message: RpcMessage;
  try {
    message = JSON.parse(text) as RpcMessage;
  } catch {
    return failure(null, { code: -32700, message: "The request is not JSON" }, 400);
  }
  if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") {
    return failure(null, { code: -32600, message: "One JSON-RPC 2.0 message was expected" }, 400);
  }
  const { id, method } = message;
  // A notification, or an answer to something this server never asks.
  if (typeof method !== "string" || id === undefined) return new Response(null, { status: 202 });
  if (typeof id !== "string" && typeof id !== "number") return failure(null, { code: -32600, message: "The id must be a string or a number" }, 400);
  const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;

  const refused = versionProblem(request.headers, method, params);
  if (refused) return failure(id, refused, 400);
  const modern = request.headers.get("mcp-protocol-version") === MODERN_VERSION;
  const complete = (result: Record<string, unknown>) =>
    Response.json({ jsonrpc: "2.0", id, result: { ...result, ...(modern ? { resultType: "complete" } : {}) } });

  switch (method) {
    case "initialize": {
      if (modern) break;
      const asked = params.protocolVersion as string;
      return complete({
        protocolVersion: SESSION_VERSIONS.includes(asked) ? asked : SESSION_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }
    case "server/discover":
      if (!modern) break;
      return complete({
        supportedVersions: [MODERN_VERSION],
        capabilities: { tools: {} },
        ttlMs: LIST_TTL_MS,
        cacheScope: "private",
        _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
      });
    case "ping":
      if (modern) break;
      return complete({});
    case "tools/list": {
      const { tools, stale } = await deps.connectors.offered(audience);
      for (const connectionId of stale) deps.waitUntil(listAgain(deps.connectors, connectionId).catch(() => undefined));
      const instructions = instructionsFor(tools);
      return complete({
        tools: tools.map(offer),
        ...(instructions ? { _meta: { "dev.opencomputer/instructions": instructions } } : {}),
        ...(modern ? { ttlMs: LIST_TTL_MS, cacheScope: "private" } : {}),
      });
    }
    case "tools/call": {
      const args = params.arguments ?? {};
      if (typeof params.name !== "string" || !args || typeof args !== "object" || Array.isArray(args)) {
        return failure(id, { code: -32602, message: "A tool's name and its arguments, an object, were expected" }, modern ? 400 : 200);
      }
      const call = { alias: params.name, args: args as Record<string, unknown>, progressToken: progressToken(params), requestId: request.headers.get("x-request-id") };
      const answer = async (signal: AbortSignal, notify?: (message: RpcMessage) => void): Promise<RpcMessage> => {
        const outcome = await callTool(deps, audience, call, signal, notify).catch((error: unknown): CallOutcome => {
          console.error(JSON.stringify({ level: "error", event: "connectors.call_failed", error: String(error) }));
          return { error: { code: -32603, message: "The call failed. Whether it was carried out is not known: check before trying it again." } };
        });
        if ("error" in outcome) return { jsonrpc: "2.0", id, error: outcome.error };
        return { jsonrpc: "2.0", id, result: { ...outcome.result, ...(modern ? { resultType: "complete" } : {}) } };
      };
      return request.headers.get("accept")?.includes("text/event-stream")
        ? streamed(answer, deps.waitUntil)
        : Response.json(await answer(AbortSignal.timeout(CALL_MS)));
    }
  }
  return failure(id, { code: -32601, message: "This server only lists and calls tools" }, modern ? 404 : 200);
}

/** In 2026-07-28 the headers repeat the body, and a difference between them is refused. */
function versionProblem(headers: Headers, method: string, params: Record<string, unknown>): RpcError | null {
  const version = headers.get("mcp-protocol-version");
  const stated = (params._meta as Record<string, unknown> | undefined)?.["io.modelcontextprotocol/protocolVersion"];
  if (version !== null && !VERSIONS.includes(version)) {
    return { code: -32022, message: "Unsupported protocol version", data: { supported: VERSIONS, requested: version } };
  }
  const mismatch = (header: string): RpcError => ({ code: -32020, message: `The ${header} header does not match the request` });
  if (version !== MODERN_VERSION) return stated === undefined ? null : mismatch("MCP-Protocol-Version");
  if (stated !== version) return mismatch("MCP-Protocol-Version");
  if (headers.get("mcp-method") !== method) return mismatch("Mcp-Method");
  if (method === "tools/call" && readHeaderValue(headers.get("mcp-name") ?? "") !== params.name) return mismatch("Mcp-Name");
  return null;
}

function progressToken(params: Record<string, unknown>): string | number | undefined {
  const token = (params._meta as Record<string, unknown> | undefined)?.progressToken;
  return typeof token === "string" || typeof token === "number" ? token : undefined;
}

/** What closes a quote, looks as if it did, or keeps ours from closing. */
const QUOTES = /["\\\u00ab\u00bb\u02ba\u02dd\u02ee\u05f4\u201c-\u201f\u2033\u2036\u275d\u275e\u3003\u301d-\u301f\uff02\uff3c\u{1f676}-\u{1f678}]/gu;

/** A name on one line, short, and without the quotes it is put between; "" when nobody could see it. */
const plain = (name: string): string =>
  name.replace(/[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]+/gu, " ").replace(QUOTES, "'")
    .trim().slice(0, SOURCE_MAX).replace(/\p{Cs}$/u, "").trim();

/**
 * Whose a tool is, as the model reads it. The names are people's words among ours, so they stand in quotes they
 * cannot close; "" when there is nothing to read.
 */
function sourceOf({ connectorName, accountLabel }: Pick<OfferedTool, "connectorName" | "accountLabel">): string {
  const [name, label] = [plain(connectorName), plain(accountLabel)];
  if (!name && !label) return "";
  return name && label && label !== name ? `"${name} (${label})"` : `"${name || label}"`;
}

/** A connector in a sentence of ours. */
const named = (connectorName = ""): string => (plain(connectorName) ? `"${plain(connectorName)}"` : "The connector");

/**
 * What the machine's own server tells the model before it has searched for a tool: which services
 * there are. A harness may show the text once in a conversation, or only its first 247 characters:
 * it speaks of the start, and the names come first.
 */
export function instructionsFor(tools: Array<Pick<OfferedTool, "connectorName" | "accountLabel">>): string | null {
  const sources = [...new Set(tools.map(sourceOf))].filter(Boolean);
  if (!sources.length) return null;
  let text = "Services connected when this conversation started: ";
  for (const [at, source] of sources.entries()) {
    const more = `and ${sources.length - at} more`;
    if (text.length + source.length + 2 > INSTRUCTIONS_MAX - INSTRUCTIONS_END.length - more.length) return `${text}${more}${INSTRUCTIONS_END}`;
    text += at < sources.length - 1 ? `${source}, ` : source;
  }
  return `${text}${INSTRUCTIONS_END}`;
}

/** A tool as the model reads it: under its alias, and saying whose it is. */
function offer(tool: OfferedTool): Record<string, unknown> {
  const { alias, definition } = tool;
  const source = sourceOf(tool);
  const description = typeof definition.description === "string" ? definition.description : "";
  return {
    name: alias,
    ...(typeof definition.title === "string" ? { title: definition.title } : {}),
    description: `[${source && `${source}: `}${definition.name}] ${description}`.trim(),
    inputSchema: withoutMarks(definition.inputSchema ?? { type: "object" }),
    ...(definition.outputSchema ? { outputSchema: definition.outputSchema } : {}),
    ...(definition.annotations ? { annotations: definition.annotations } : {}),
  };
}

const remoteServer = (connectors: SessionConnectors, access: RemoteAccess, connectionId: string, thread: string): RemoteServer =>
  new RemoteServer(
    access,
    (protocol) => connectors.rememberProtocol(connectionId, thread, protocol),
    (refused) => connectors.renewed(connectionId, refused),
  );

/** Lists a connection's tools at its server and records what changed, or that it could not. */
export async function listAgain(connectors: SessionConnectors, connectionId: string): Promise<ToolInventory | null> {
  const access = await connectors.remoteAccess(connectionId, "");
  if (!access) return null;
  const startedAt = Date.now();
  const server = remoteServer(connectors, access, connectionId, "");
  let tools: ToolDefinition[];
  try {
    tools = await server.listTools();
  } catch (error) {
    if (error instanceof RemoteFailure) await connectors.listingFailed(connectionId, `${error.message}.`, startedAt);
    throw error;
  }
  return connectors.recordListing(connectionId, tools, startedAt);
}

const REFUSALS: Record<CallRefusal, (connector: string) => string> = {
  tool_not_available: () => "This tool is not available to this session. List the tools again to see those that are.",
  tool_changed: (connector) =>
    `${connector} has changed what this tool does since it was approved, so it is held until the person who connected it approves the change.`,
  tool_not_checked: (connector) => `${connector} could not be asked whether this tool is still the one that was approved, so it was not called. Try again later.`,
  too_many_calls: (connector) => `Too many calls to ${connector} are under way. Wait for one to finish, then try again.`,
};

type CallOutcome = { result: Record<string, unknown> } | { error: RpcError };

async function callTool(
  deps: McpRouteDeps,
  audience: ComputerGrantAudience,
  call: { alias: string; args: Record<string, unknown>; progressToken?: string | number; requestId: string | null },
  signal: AbortSignal,
  notify?: (message: RpcMessage) => void,
): Promise<CallOutcome> {
  const { connectors } = deps;
  const refuse = (code: CallRefusal, connectorName?: string): CallOutcome => ({
    error: { code: -32602, message: REFUSALS[code](named(connectorName)), data: { code } },
  });
  const note: CallNote = { requestId: call.requestId, argumentBytes: bytesOf(call.args) };
  let admission = await connectors.beginCall(audience, call.alias, note);
  if ("stale" in admission) {
    await listAgain(connectors, admission.stale).catch(() => null);
    admission = await connectors.beginCallListed(audience, call.alias, note);
  }
  if ("refused" in admission) return refuse(admission.refused, admission.connectorName);

  const { lease, connectionId, connectorName, accountLabel, tool } = admission.admitted;
  const connector = named(connectorName);
  let end: CallEnd = { outcome: "failed", answerBytes: 0 };
  try {
    const access = await connectors.remoteAccess(connectionId, audience.sessionKey);
    if (!access) {
      end = { outcome: "tool_not_available", answerBytes: 0 };
      return refuse("tool_not_available");
    }
    const server = remoteServer(connectors, access, connectionId, audience.sessionKey);
    const answer = await server.callTool(tool, call.args, {
      signal,
      ...(call.progressToken !== undefined ? { progressToken: call.progressToken } : {}),
      ...(notify ? { onNotification: (message) => message.method === "notifications/progress" && notify(message) } : {}),
    });
    const well = !answer.error && answer.result?.isError !== true && answer.result?.resultType !== "input_required";
    end = { outcome: well ? "answered" : "tool_error", answerBytes: bytesOf(answer.result ?? answer.error) };
    if (well) deps.waitUntil(deps.succeeded({ service: connectorName, connection: { id: connectionId, label: accountLabel } }));
    if (answer.error) return failed(`${connector} refused the call: ${String(answer.error.message).slice(0, 2_000)}`);
    const result = answer.result ?? {};
    if (result.resultType === "input_required") {
      return failed(`${connector} asked for more from the person before it goes on, which connectors do not support yet.`);
    }
    return {
      result: {
        content: Array.isArray(result.content) ? result.content : [],
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
        ...(result.isError === true ? { isError: true } : {}),
      },
    };
  } catch (error) {
    if (!(error instanceof RemoteFailure)) throw error;
    end = { outcome: error.trouble, answerBytes: 0 };
    if (challengeParameter(error.challenge, "error") === "insufficient_scope") {
      const asked = await connectors.wantScopes(connectionId, scopesIn(challengeParameter(error.challenge, "scope")));
      if (asked) return failed(`${connector} wants more access for this than it was given. Whoever connected it can connect it again, and will be asked for that access then.`);
    }
    return failed(
      `${connector}: ${error.message}.${error.maybeDone ? " Whether the call was carried out is not known: check before trying it again." : ""}`,
    );
  } finally {
    deps.waitUntil(connectors.endCall(lease, end));
  }
}

const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value ?? null)).byteLength;

/** Trouble the model should read, rather than an error of the protocol. */
const failed = (text: string): CallOutcome => ({ result: { content: [{ type: "text", text }], isError: true } });

function streamed(
  answer: (signal: AbortSignal, notify: (message: RpcMessage) => void) => Promise<RpcMessage>,
  waitUntil: (promise: Promise<unknown>) => void,
): Response {
  const encoder = new TextEncoder();
  // The client closing the stream is how it cancels.
  const gone = new AbortController();
  let beat: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => {
        if (!gone.signal.aborted) controller.enqueue(encoder.encode(text));
      };
      const send = (message: RpcMessage) => write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      write(": open\n\n");
      beat = setInterval(() => write(": waiting\n\n"), KEEPALIVE_MS);
      const work = answer(AbortSignal.any([gone.signal, AbortSignal.timeout(CALL_MS)]), send)
        .then((message) => {
          send(message);
          if (!gone.signal.aborted) controller.close();
        })
        .catch((error: unknown) => {
          console.error(JSON.stringify({ level: "error", event: "connectors.call_failed", error: String(error) }));
          if (!gone.signal.aborted) controller.error(error);
        })
        .finally(() => clearInterval(beat));
      waitUntil(work);
    },
    cancel() {
      clearInterval(beat);
      gone.abort();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
}

function failure(id: string | number | null, error: RpcError, status: number): Response {
  return Response.json({ jsonrpc: "2.0", id, error }, { status });
}

async function boundedText(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) return null;
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for await (const chunk of request.body ?? []) {
    bytes += (chunk as Uint8Array).byteLength;
    if (bytes > MAX_REQUEST_BYTES) return null;
    text += decoder.decode(chunk as Uint8Array, { stream: true });
  }
  return text + decoder.decode();
}
