/**
 * The platform as a client of a connector's MCP server (design 032 §4). It lists tools and calls one,
 * in the protocol of 2026-07-28 or, for a server that does not speak it, the ones before, which
 * open a session first. It offers the server nothing in return: no sampling, roots or elicitation.
 *
 * Small and our own rather than the SDK's, since what matters here is what the SDK leaves to its
 * caller: how many bytes are read, where a request may go, and whether a call that failed may have
 * been carried out.
 */

import type { HeaderCredential, RemoteAccess, RemoteProtocol, RemoteTrouble, ToolDefinition } from "./contract.js";
import { HeadersTooLarge, hasValidMarks, headerValue, parameterHeaders } from "./mirrored-headers.js";
import { AddressRefused, mayCarryKey, publicFetch } from "./network.js";

export const MODERN_VERSION = "2026-07-28";
export const SESSION_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const CLIENT_INFO = { name: "opencomputer", title: "OpenComputer", version: "1.0.0" };

const MAX_PAGES = 20;
const MAX_TOOLS = 1_000;
const MAX_LISTING_BYTES = 4 * 1024 * 1024;
const MAX_HANDSHAKE_BYTES = 256 * 1024;
export const MAX_RESULT_BYTES = 8 * 1024 * 1024;
/** What a server may ask of its client while it answers one request: room for a ping every ten seconds of the longest call. */
const MAX_ASKED = 32;
const HANDSHAKE_MS = 15_000;
const LISTING_MS = 30_000;
const CANCEL_MS = 5_000;

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}
export interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: Record<string, unknown>;
  error?: RpcError;
}

export class RemoteFailure extends Error {
  constructor(
    readonly trouble: RemoteTrouble,
    message: string,
    /** The server may have acted on the request. */
    readonly maybeDone = false,
    /** What a server that wants a sign-in said about it: its `WWW-Authenticate`. */
    readonly challenge = "",
  ) {
    super(message);
  }
}

export interface CallOptions {
  signal: AbortSignal;
  /** The caller's `_meta` a server may see: its progress token. */
  progressToken?: string | number;
  onNotification?: (message: RpcMessage) => void;
}

interface Exchange {
  status: number;
  headers: Headers;
  answer: RpcMessage | null;
}

export class RemoteServer {
  #protocol: RemoteProtocol | undefined;
  #credential: HeaderCredential | undefined;
  #renewed = false;
  /** Calls that share a session run at once, each with its own RemoteServer, and a cancellation names only an id. */
  #nextId = Math.floor(Math.random() * 2 ** 30);

  constructor(
    private readonly access: RemoteAccess,
    /** Told once it is known how the server is spoken to, so the next caller need not ask. */
    private readonly remember: (protocol: RemoteProtocol) => Promise<void> | void,
    /** Another credential in place of one the server no longer takes, where there can be one. */
    private readonly renew?: (refused: HeaderCredential) => Promise<HeaderCredential | null>,
  ) {
    this.#protocol = access.protocol;
    this.#credential = access.credential;
  }

  /** Every tool the server lists; one that breaks the protocol's rules for its name or its parameters is left out. */
  async listTools(): Promise<ToolDefinition[]> {
    const signal = AbortSignal.timeout(LISTING_MS);
    const tools = new Map<string, ToolDefinition>();
    let bytes = MAX_LISTING_BYTES;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer = await this.#request("tools/list", cursor === undefined ? {} : { cursor }, { signal, maxBytes: bytes });
      if (answer.error) throw new RemoteFailure("not_mcp", `The server would not list its tools: ${brief(answer.error.message)}`);
      const listed = answer.result?.tools;
      if (!Array.isArray(listed)) throw new RemoteFailure("not_mcp", "The server's list of tools could not be read");
      for (const tool of listed as ToolDefinition[]) {
        if (!tool || typeof tool.name !== "string" || !isToolName(tool.name)) continue;
        if (hasValidMarks(tool)) tools.set(tool.name, tool);
      }
      bytes -= JSON.stringify(listed).length;
      if (tools.size > MAX_TOOLS || bytes <= 0) throw new RemoteFailure("too_large", "The server lists too many tools");
      const next = answer.result?.nextCursor;
      if (typeof next !== "string" || !next) return [...tools.values()];
      cursor = next;
    }
    throw new RemoteFailure("too_large", "The server's list of tools has no end");
  }

  async callTool(definition: ToolDefinition, args: Record<string, unknown>, options: CallOptions): Promise<RpcMessage> {
    return this.#request(
      "tools/call",
      { name: definition.name, arguments: args },
      { ...options, maxBytes: MAX_RESULT_BYTES, name: definition.name, headers: () => parameterHeaders(definition, args) },
    );
  }

  /** One request in the server's protocol, found out first if need be and once more if it has moved on. */
  async #request(
    method: string,
    params: Record<string, unknown>,
    options: Partial<CallOptions> & { signal: AbortSignal; maxBytes: number; name?: string; headers?: () => Record<string, string> },
  ): Promise<RpcMessage> {
    for (let attempt = 0; ; attempt += 1) {
      const protocol = (this.#protocol ??= await this.#handshake(options.signal));
      const id = this.#nextId++;
      const { status, answer } = await this.#send(protocol, { jsonrpc: "2.0", id, method, params }, options).catch(async (error: unknown) => {
        if (options.signal.aborted) await this.#cancel(protocol, id);
        throw error;
      });
      // Both mean it was not carried out: a session the server has ended, a protocol it no longer speaks.
      const error = answer?.error;
      const movedOn =
        (status === 404 && error?.code !== -32601) || error?.code === -32022 ||
        (status === 400 && protocol.sessionId !== undefined && /session/i.test(error?.message ?? ""));
      if (movedOn && attempt === 0 && this.access.protocol === protocol) {
        this.#protocol = undefined;
        continue;
      }
      if (answer) return answer;
      throw new RemoteFailure("not_mcp", `The server answered ${status}`, status >= 500 || status < 300);
    }
  }

  /** Tells the server to stop. In 2026-07-28 the closed request says it, and before that a closed one meant nothing. */
  async #cancel(protocol: RemoteProtocol, requestId: number): Promise<void> {
    if (protocol.version === MODERN_VERSION) return;
    await this.#send(
      protocol,
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "Nobody waits for the answer any longer" } },
      { signal: AbortSignal.timeout(CANCEL_MS), maxBytes: MAX_HANDSHAKE_BYTES },
    ).catch(() => undefined);
  }

  async #handshake(outer: AbortSignal): Promise<RemoteProtocol> {
    const signal = AbortSignal.any([outer, AbortSignal.timeout(HANDSHAKE_MS)]);
    const bounds = { signal, maxBytes: MAX_HANDSHAKE_BYTES };
    const modern: RemoteProtocol = { version: MODERN_VERSION };
    const discovered = await this.#send(modern, { jsonrpc: "2.0", id: this.#nextId++, method: "server/discover", params: {} }, bounds);
    const versions = discovered.answer?.result?.supportedVersions;
    if (Array.isArray(versions) && versions.includes(MODERN_VERSION)) {
      await this.remember(modern);
      return modern;
    }
    const opened = await this.#send(
      { version: SESSION_VERSIONS[0]! },
      {
        jsonrpc: "2.0",
        id: this.#nextId++,
        method: "initialize",
        params: { protocolVersion: SESSION_VERSIONS[0], capabilities: {}, clientInfo: CLIENT_INFO },
      },
      bounds,
    );
    const version = opened.answer?.result?.protocolVersion;
    if (typeof version !== "string") throw new RemoteFailure("not_mcp", "The address does not answer as an MCP server");
    if (!SESSION_VERSIONS.includes(version)) throw new RemoteFailure("not_mcp", `The server speaks MCP ${brief(version)}, which is not supported`);
    const sessionId = opened.headers.get("mcp-session-id") ?? undefined;
    const protocol: RemoteProtocol = { version, ...(sessionId ? { sessionId } : {}) };
    await this.#send(protocol, { jsonrpc: "2.0", method: "notifications/initialized" }, bounds);
    await this.remember(protocol);
    return protocol;
  }

  async #send(
    protocol: RemoteProtocol,
    message: RpcMessage,
    options: Partial<CallOptions> & { signal: AbortSignal; maxBytes: number; name?: string; headers?: () => Record<string, string> },
  ): Promise<Exchange> {
    const modern = protocol.version === MODERN_VERSION;
    const meta = {
      ...(modern
        ? {
            "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
            "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
            "io.modelcontextprotocol/clientCapabilities": {},
          }
        : {}),
      ...(options.progressToken !== undefined ? { progressToken: options.progressToken } : {}),
    };
    const params = Object.keys(meta).length ? { ...(message.params as object | undefined), _meta: meta } : message.params;
    // Whether the server may have the request: from when it is sent until it refuses it.
    let sent = false;
    const credential = this.#credential;
    if (credential && !mayCarryKey(credential.name)) throw new RemoteFailure("sign_in_refused", "The connection's key is under a header that cannot carry one");
    try {
      const response = await publicFetch(this.access.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "user-agent": "OpenComputer",
          ...(message.method === "initialize" ? {} : { "mcp-protocol-version": protocol.version }),
          ...(protocol.sessionId ? { "mcp-session-id": protocol.sessionId } : {}),
          ...(modern ? { "mcp-method": message.method!, ...(options.name ? { "mcp-name": headerValue(options.name) } : {}), ...options.headers?.() } : {}),
          ...(credential ? { [credential.name]: credential.value } : {}),
        },
        body: JSON.stringify({ ...message, ...(params === undefined ? {} : { params }) }),
        signal: options.signal,
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        // Refused, so not carried out: it can be sent again. Once, or a server that takes no token has us ask for ever.
        if (response.status === 401 && credential && this.renew && !this.#renewed) {
          this.#renewed = true;
          const another = await this.renew(credential);
          if (another) {
            this.#credential = another;
            return await this.#send(protocol, message, options);
          }
        }
        throw new RemoteFailure("sign_in_refused", "The server did not accept the connection's sign-in", false, response.headers.get("www-authenticate") ?? "");
      }
      sent = response.ok;
      const answer = message.method === undefined || message.id === undefined ? await drop(response) : await this.#answer(protocol, message.id!, response, options);
      return { status: response.status, headers: response.headers, answer };
    } catch (error) {
      if (error instanceof RemoteFailure) throw error;
      if (error instanceof HeadersTooLarge) throw new RemoteFailure("too_large", error.message);
      if (error instanceof AddressRefused) throw new RemoteFailure("address_refused", error.message);
      // A fetch that failed does not say whether its request arrived.
      const late = options.signal.aborted && "The server did not answer in time";
      if (sent) throw new RemoteFailure("cut_off", late || "The server's answer was cut off", true);
      throw new RemoteFailure("unreachable", late || "The server could not be reached", true);
    }
  }

  /** The response to `id`, out of a JSON body or a stream; null when the body holds none. */
  async #answer(
    protocol: RemoteProtocol,
    id: string | number,
    response: Response,
    options: { signal: AbortSignal; maxBytes: number; onNotification?: (message: RpcMessage) => void },
  ): Promise<RpcMessage | null> {
    const streamed = response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream");
    let answer: RpcMessage | null = null;
    let asked = 0;
    // One at a time, and none left running once the server has answered.
    const done = new AbortController();
    let declines = Promise.resolve();
    const take = (text: string) => {
      const parsed = parse(text);
      for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!message || typeof message !== "object") continue;
        if (message.method !== undefined) {
          if (message.id === undefined || message.id === null) options.onNotification?.(message);
          else if (++asked > MAX_ASKED) throw new RemoteFailure("not_mcp", "The server asked too much of its client", true);
          else if (protocol.version !== MODERN_VERSION) declines = declines.then(() => this.#decline(protocol, message, done.signal));
        } else if (message.id === id || (!streamed && message.error && (message.id === undefined || message.id === null))) answer ??= message;
      }
      return answer !== null;
    };
    if (!response.body) return null;
    try {
      if (streamed) {
        await readEvents(response.body, options.maxBytes, take);
        if (!answer) throw new RemoteFailure("cut_off", "The server's answer was cut off", true);
        return answer;
      }
      let text = "";
      await readText(response.body, options.maxBytes, (chunk) => { text += chunk; return false; });
      take(text);
      return answer;
    } finally {
      done.abort();
      await declines;
    }
  }

  /** The older protocols let a server ask its client things. It is told no, so it does not wait. */
  async #decline(protocol: RemoteProtocol, asked: RpcMessage, done: AbortSignal): Promise<void> {
    if (done.aborted) return;
    const reply = asked.method === "ping" ? { result: {} } : { error: { code: -32601, message: "Not supported by this client" } };
    await this.#send(protocol, { jsonrpc: "2.0", id: asked.id!, ...reply }, {
      signal: AbortSignal.any([done, AbortSignal.timeout(HANDSHAKE_MS)]),
      maxBytes: MAX_HANDSHAKE_BYTES,
    }).catch(() => undefined);
  }
}

async function drop(response: Response): Promise<null> {
  await response.body?.cancel();
  return null;
}

function parse(text: string): RpcMessage | RpcMessage[] | null {
  try {
    return JSON.parse(text) as RpcMessage | RpcMessage[];
  } catch {
    return null;
  }
}

/** One word, with nothing nobody sees and nothing that ends the brackets it is shown to the model in. */
const isToolName = (name: string) =>
  name.length > 0 && name.length <= 256 && !/[\s\p{C}\p{Default_Ignorable_Code_Point}\u2800[\]"]/u.test(name);

const brief = (text: unknown) => String(text).replace(/\s+/g, " ").slice(0, 300);

/** Reads until `take` has what it wants, the body ends, or it is larger than allowed. */
export async function readText(body: ReadableStream<Uint8Array>, maxBytes: number, take: (text: string) => boolean): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        take(decoder.decode());
        return;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new RemoteFailure("too_large", "The server's answer is too large", true);
      if (take(decoder.decode(value, { stream: true }))) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Server-sent events: `take` gets each one's data, and says when it has enough. */
export async function readEvents(body: ReadableStream<Uint8Array>, maxBytes: number, take: (data: string) => boolean): Promise<void> {
  let line: string[] = [];
  let data: string[] = [];
  let afterCr = false;
  await readText(body, maxBytes, (text) => {
    // A line may end in CR LF, LF or CR, and a chunk between the two.
    const chunk = afterCr && text.startsWith("\n") ? text.slice(1) : text;
    if (text) afterCr = text.endsWith("\r");
    // A long line comes in many chunks: it is put together once, at its end.
    const lines = chunk.split(/\r\n|\n|\r/);
    if (lines.length > 1) lines[0] = line.splice(0).join("") + lines[0]!;
    line.push(lines.pop()!);
    for (const each of lines) {
      if (each === "") {
        const event = data.join("\n");
        data = [];
        if (event && take(event)) return true;
      } else if (each.startsWith("data:")) data.push(each.slice(each[5] === " " ? 6 : 5));
    }
    return false;
  });
}
