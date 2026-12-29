import { createHash } from "node:crypto";

import type { MemoryRepositoryCredential } from "./computer-memory.js";
import type { ResolvedConfig } from "./config.js";
import type { OrgKeyProvider, OrgModelKey } from "./computer-model-key.js";
import type { OrgFallback, OrgFallbackKind, OrgFallbacks } from "./computer-model-fallbacks.js";

export interface OpenComputerIdentity {
  user_id: string | null;
  email: string | null;
  org_id: string;
  org_name: string | null;
}

/** An account the platform holds an OAuth credential for. */
export interface ServiceConnection {
  id: string;
  /** `google` or `github` — the grant, not the API being called. */
  provider: string;
  /** The alias it was connected under; what an agent passes as `label`. */
  label: string;
  /** Who the account belongs to, e.g. the mailbox address. */
  displayName?: string;
  scopes?: string[];
  status: string;
}

/** A connection granted to the organization's computer (work 080). */
export interface ComputerServiceAttachment {
  service: string;
  provider: string;
  label: string;
  connectionId: string;
  connection: ServiceConnection;
  /** `session` (one Slack thread), `user` (one Slack user's threads) or `everyone`. */
  scope: "session" | "user" | "everyone";
  subject: string;
  grantedBy: string;
  createdAt: string;
  updatedAt: string;
}

export class APIError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The typed reason from `{ error: { code } }` when the API sent one. */
    readonly code?: string,
    /** Where the human can resolve the error (e.g. billing checkout). */
    readonly actionUrl?: string,
    /** Why billing halted the org (the edge's orgs.halt_reason), on a 402. */
    readonly haltReason?: string,
  ) {
    super(message);
  }
}

// The API sends typed fields either nested under `error: { code, ... }`
// (managed-agents routes) or flat beside a string `error` (sandbox routes).
function errorField(body: unknown, field: string): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const error = record.error;
  if (error && typeof error === "object") {
    const value = (error as Record<string, unknown>)[field];
    if (typeof value === "string") return value;
  }
  const flat = record[field];
  return typeof flat === "string" ? flat : undefined;
}

function errorCode(body: unknown): string | undefined {
  return errorField(body, "code");
}

export interface CreditsStatus {
  usagePlan: "base" | "pro" | "max";
  creditsRemainingCents: number;
  lowCreditThresholdCents: number;
  isLow: boolean;
  isHalted: boolean;
  /** Why billing halted the org (orgs.halt_reason); absent from older APIs. */
  haltReason?: string | null;
  /** The warning to show before a halt (orgs.billing_warning). */
  billingWarning?: string | null;
  /** On work-minute pricing (the trial and the $20 / $200 plans). */
  workMinutes?: boolean;
  billingUrl: string;
  upgradeUrl: string;
  /**
   * Plans shown to this org. `firstMonthPriceUsd` (Max only, newer APIs): the
   * first month's price when the org has never paid.
   */
  plans: Array<{
    id: "pro" | "max";
    name?: string;
    priceUsd: number;
    creditsUsd: number;
    firstMonthPriceUsd?: number;
  }>;
}

function errorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    if (typeof record.error === "string") return record.error;
    if (record.error && typeof record.error === "object") {
      const message = (record.error as Record<string, unknown>).message;
      if (typeof message === "string") return message;
    }
    if (typeof record.detail === "string") return record.detail;
    if (typeof record.message === "string") return record.message;
    if (typeof record.title === "string") return record.title;
  }
  return `OpenComputer request failed (${status})`;
}

/** `POST /api/managed-agents/computer/agent/connect`: the connect code is the only credential. */
export interface ComputerConnectRequest {
  code: string;
  provider: "claude" | "codex";
  /** Claude: the `claude setup-token` token. */
  token?: string;
  /** Codex: the Codex CLI auth.json object. */
  authJson?: {
    auth_mode: "chatgpt";
    tokens: { id_token: string; access_token: string; refresh_token: string };
  };
}

export interface ComputerConnectResponse {
  provider: "claude" | "codex";
  connected: boolean;
}

export class OpenComputerClient {
  constructor(
    private readonly config: ResolvedConfig,
    private readonly idempotencyKey?: string,
  ) {}

  /**
   * The caller's key scoped to one operation. Extra `parts` distinguish
   * operations that share a URL but target different resources (one export
   * per workspace path), so a stable key still retries each of them.
   */
  private derivedIdempotencyKey(
    method: string,
    path: string,
    ...parts: string[]
  ): string {
    const hash = createHash("sha256")
      .update(this.idempotencyKey ?? "")
      .update("\0")
      .update(method)
      .update("\0")
      .update(path);
    for (const part of parts) hash.update("\0").update(part);
    return hash.digest("hex");
  }

  private async response(
    path: string,
    init: RequestInit = {},
    authenticated = true,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (authenticated) {
      if (!this.config.apiKey) {
        throw new Error(
          "Not logged in. Run `opencomputer login` or set OPENCOMPUTER_API_KEY.",
        );
      }
      headers.set("x-api-key", this.config.apiKey);
    }
    const method = (init.method ?? "GET").toUpperCase();
    // The caller's key names an operation on a target; the body is what the
    // backend compares under that key. Hashing the body in would make a
    // retry with different inputs a new operation instead of the conflict
    // the key promises.
    if (
      this.idempotencyKey &&
      method !== "GET" &&
      method !== "HEAD" &&
      !headers.has("idempotency-key")
    ) {
      headers.set("idempotency-key", this.derivedIdempotencyKey(method, path));
    }
    const response = await fetch(`${this.config.apiUrl}${path}`, {
      ...init,
      headers,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => undefined);
      throw new APIError(
        errorMessage(body, response.status),
        response.status,
        errorCode(body),
        errorField(body, "actionUrl") ?? errorField(body, "upgradeUrl"),
        errorField(body, "haltReason"),
      );
    }
    return response;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    authenticated = true,
  ): Promise<T> {
    const response = await this.response(path, init, authenticated);
    if (response.status === 204) return undefined as T;
    const body: unknown = await response.json().catch(() => undefined);
    return body as T;
  }

  /**
   * Prepaid credit status; `null` for orgs without a credit meter (legacy billing).
   * `display`: the caller shows the returned billing warning, so the edge counts it.
   */
  async credits(display = false): Promise<CreditsStatus | null> {
    try {
      return await this.request<CreditsStatus>(`/api/billing/credits${display ? "?display=1" : ""}`);
    } catch (error) {
      if (error instanceof APIError && (error.status === 404 || error.status === 503)) {
        return null;
      }
      throw error;
    }
  }

  startLogin() {
    return this.request<{
      device_code: string;
      user_code: string;
      verification_uri: string;
      verification_uri_complete: string;
      expires_in: number;
      interval: number;
    }>("/auth/cli/device", { method: "POST" }, false);
  }

  exchangeLogin(deviceCode: string, credentialName: string) {
    return this.request<{
      status: "authorization_pending" | "authorized";
      retry_after?: number;
      credential?: {
        id: string;
        key: string;
        key_prefix: string;
        name: string;
      };
    }>(
      "/auth/cli/device/exchange",
      {
        method: "POST",
        body: JSON.stringify({
          device_code: deviceCode,
          credential_name: credentialName,
        }),
      },
      false,
    );
  }

  whoami() {
    return this.request<OpenComputerIdentity>("/api/whoami");
  }

  /** Unauthenticated on purpose: no API key is sent even when one is configured. */
  connectComputerAgent(body: ComputerConnectRequest) {
    return this.request<ComputerConnectResponse>(
      "/api/managed-agents/computer/agent/connect",
      { method: "POST", body: JSON.stringify(body) },
      false,
    );
  }

  revokeCredential() {
    return this.request<void>("/auth/cli/credential", { method: "DELETE" });
  }

  /** A one-hour credential for the organization's memory repository (work 170). */
  memoryRepositoryCredential() {
    return this.request<MemoryRepositoryCredential>(
      "/api/managed-agents/memory/repository/credentials",
      { method: "POST" },
    );
  }

  // ── Connected services ───────────────────────────────────────────────────
  // Accounts the platform holds an OAuth credential for, reached from an agent
  // with callService(). The provider segment is the grant — google covers
  // gmail, calendar, drive and sheets; github and linear are their own.

  async serviceConnections(): Promise<ServiceConnection[]> {
    const result = await this.request<{ connections: ServiceConnection[] }>(
      "/api/managed-agents/connections",
    );
    return result.connections ?? [];
  }

  /**
   * Begin connecting an account. Returns a link for whoever owns it to open;
   * no credential passes through the CLI, and the person consenting never
   * signs in to OpenComputer.
   */
  linkServiceConnection(input: {
    service: string;
    label?: string;
    reconnect?: boolean;
  }) {
    const provider =
      input.service === "github" || input.service === "linear"
        ? input.service
        : "google";
    return this.request<{
      service: string;
      label: string;
      status: string;
      authorizationUrl?: string;
      connectionId?: string;
      expiresAt?: string;
    }>(`/api/managed-agents/connections/${provider}/link`, {
      method: "POST",
      body: JSON.stringify({
        service: input.service,
        ...(input.label ? { label: input.label } : {}),
        ...(input.reconnect ? { reconnect: true } : {}),
      }),
    });
  }

  async computerServiceConnections(): Promise<ComputerServiceAttachment[]> {
    const result = await this.request<{
      attachments: ComputerServiceAttachment[];
    }>("/api/managed-agents/computer/service-connections");
    return result.attachments ?? [];
  }

  /** Grants one of your connections to everyone on the computer (admins only). */
  grantComputerServiceConnection(connectionId: string) {
    return this.request<ComputerServiceAttachment>(
      "/api/managed-agents/computer/service-connections",
      { method: "POST", body: JSON.stringify({ connectionId }) },
    );
  }

  /**
   * Calls a service through a connection, as the connections route proxies
   * it: the answer is the provider's response as JSON. On the computer, only
   * granted connections answer.
   */
  connectionFetch(input: {
    service: string;
    path: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    label?: string;
  }) {
    const provider =
      input.service === "linear" || input.service === "github"
        ? input.service
        : "google";
    return this.request<unknown>(
      `/api/managed-agents/connections/${provider}/fetch`,
      { method: "POST", body: JSON.stringify(input) },
    );
  }

  /**
   * Revokes one grant of a connection to the computer, named by its scope
   * and subject (the session key or Slack user ID; none for `everyone`).
   * The connection's other grants stay.
   */
  revokeComputerServiceConnection(
    connectionId: string,
    grant: { scope: ComputerServiceAttachment["scope"]; subject?: string },
  ) {
    return this.request<void>(
      "/api/managed-agents/computer/service-connections",
      {
        method: "DELETE",
        body: JSON.stringify({
          connectionId,
          scope: grant.scope,
          ...(grant.scope === "everyone" ? {} : { subject: grant.subject }),
        }),
      },
    );
  }

  /**
   * Live status for one connected account.
   *
   * Unlike the listing, this reconciles: it asks the provider whether the
   * consent completed and records the answer. A connection that was left
   * `pending` in the listing becomes `connected` here once someone has
   * actually authorized it.
   */
  serviceConnectionStatus(input: { service: string; label: string }) {
    const provider =
      input.service === "github" || input.service === "linear"
        ? input.service
        : "google";
    const query = new URLSearchParams({
      service: input.service,
      label: input.label,
    });
    return this.request<{
      service: string;
      label: string;
      status: string;
      connectionId?: string;
      scopes?: string[];
    }>(
      `/api/managed-agents/connections/${provider}/status?${query.toString()}`,
    );
  }

  disconnectServiceConnection(input: {
    service: string;
    connectionId: string;
  }) {
    const provider =
      input.service === "github" || input.service === "linear"
        ? input.service
        : "google";
    const query = new URLSearchParams({
      service: input.service,
      connectionId: input.connectionId,
    });
    return this.request<void>(
      `/api/managed-agents/connections/${provider}?${query.toString()}`,
      { method: "DELETE" },
    );
  }

  /** `GET /api/managed-agents/computer/model-key`: both organization keys, last four only. */
  async computerModelKeys(): Promise<Record<OrgKeyProvider, OrgModelKey>> {
    return (
      await this.request<{ keys: Record<OrgKeyProvider, OrgModelKey> }>(
        "/api/managed-agents/computer/model-key",
      )
    ).keys;
  }

  /** An admin sets the organization's key for one provider; the backend checks its format. */
  async setComputerModelKey(
    provider: OrgKeyProvider,
    key: string,
  ): Promise<OrgModelKey> {
    return (
      await this.request<{ key: OrgModelKey }>(
        `/api/managed-agents/computer/model-key/${provider}`,
        { method: "PUT", body: JSON.stringify({ key }) },
      )
    ).key;
  }

  async removeComputerModelKey(provider: OrgKeyProvider): Promise<void> {
    await this.request<void>(
      `/api/managed-agents/computer/model-key/${provider}`,
      { method: "DELETE" },
    );
  }

  /** `GET /api/managed-agents/computer/model-fallbacks`: both providers' fallbacks in order, last four only. */
  async computerModelFallbacks(): Promise<OrgFallbacks> {
    return (
      await this.request<{ fallbacks: OrgFallbacks }>(
        "/api/managed-agents/computer/model-fallbacks",
      )
    ).fallbacks;
  }

  /** An admin appends a fallback; the backend checks the value's format for its kind. */
  async addComputerModelFallback(
    provider: OrgKeyProvider,
    input: { kind: OrgFallbackKind; label?: string; key: string },
  ): Promise<OrgFallback> {
    return (
      await this.request<{ fallback: OrgFallback }>(
        `/api/managed-agents/computer/model-fallbacks/${provider}`,
        { method: "POST", body: JSON.stringify(input) },
      )
    ).fallback;
  }

  async reorderComputerModelFallbacks(
    provider: OrgKeyProvider,
    ids: string[],
  ): Promise<OrgFallback[]> {
    return (
      await this.request<{ fallbacks: OrgFallback[] }>(
        `/api/managed-agents/computer/model-fallbacks/${provider}/order`,
        { method: "PUT", body: JSON.stringify({ ids }) },
      )
    ).fallbacks;
  }

  async renameComputerModelFallback(id: string, label: string): Promise<OrgFallback> {
    return (
      await this.request<{ fallback: OrgFallback }>(
        `/api/managed-agents/computer/model-fallbacks/${encodeURIComponent(id)}`,
        { method: "PATCH", body: JSON.stringify({ label }) },
      )
    ).fallback;
  }

  async removeComputerModelFallback(id: string): Promise<void> {
    await this.request<void>(
      `/api/managed-agents/computer/model-fallbacks/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }

}
