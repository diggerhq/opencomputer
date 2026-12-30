import type { GitHubAppPermission, MintedRepository } from "../protocol.js";

export const GITHUB_API = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_USER_AGENT = "opencomputer-managed-agents";
const APP_JWT_BACKDATE_SECONDS = 60;
const APP_JWT_TTL_SECONDS = 540;

export const GITHUB_PERMISSION_KEYS = new Set([
  "actions",
  "checks",
  "contents",
  "issues",
  "metadata",
  "pull_requests",
]);

export type GitHubPermissions = Record<string, GitHubAppPermission>;

/**
 * The most an agent's `git` and `gh` on a computer may do: what the
 * OpenComputer App asks for today. It names every permission rather than
 * taking all the installation grants, so a permission the App gains for
 * itself (the organization's self-hosted runners for CI, work 168) never
 * reaches an agent; neither does repository administration.
 */
export const AGENT_GITHUB_PERMISSIONS: Readonly<GitHubPermissions> = Object.freeze({
  actions: "write",
  checks: "write",
  contents: "write",
  issues: "write",
  metadata: "read",
  pull_requests: "write",
  workflows: "write",
});

const PERMISSION_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

/**
 * Each permission of `ceiling` the installation grants, at the lower of the
 * two levels. GitHub refuses (422) a token that asks for a permission the
 * installation has not granted, so a ceiling is narrowed to the grant first.
 */
export function permissionsWithin(
  ceiling: Readonly<GitHubPermissions>,
  granted: Readonly<Record<string, string>>,
): GitHubPermissions {
  const permissions: GitHubPermissions = {};
  for (const [name, level] of Object.entries(ceiling)) {
    const grant = PERMISSION_RANK[granted[name] ?? ""];
    if (!grant) continue;
    permissions[name] = grant < PERMISSION_RANK[level]! ? "read" : level;
  }
  return permissions;
}

export type GitHubMintErrorCode =
  | "github_unavailable"
  | "github_permission_missing"
  | "installation_not_found"
  | "installation_ambiguous"
  | "installation_suspended"
  | "mint_rate_limited"
  | "app_auth_failed"
  | "mint_failed";

export class GitHubMintError extends Error {
  readonly code: GitHubMintErrorCode;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  /** The HTTP status GitHub answered, where one was read (the CI router's runner-group fallback reads 403 and 422). */
  readonly status?: number;

  constructor(
    code: GitHubMintErrorCode,
    message: string,
    options: { retryable?: boolean; retryAfterSeconds?: number; status?: number } = {},
  ) {
    super(message);
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.retryAfterSeconds = options.retryAfterSeconds;
    if (options.status !== undefined) this.status = options.status;
  }
}

export function parseGitHubPermissions(value: unknown): GitHubPermissions | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > GITHUB_PERMISSION_KEYS.size) {
    return null;
  }
  const permissions: GitHubPermissions = {};
  for (const [name, level] of entries) {
    if (
      !GITHUB_PERMISSION_KEYS.has(name) ||
      (level !== "read" && level !== "write") ||
      (name === "metadata" && level !== "read")
    ) {
      return null;
    }
    permissions[name] = level;
  }
  return Object.fromEntries(
    Object.entries(permissions).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function pemBody(pem: string, label: string): Uint8Array | null {
  const match = pem.match(
    new RegExp(
      `-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----`,
    ),
  );
  if (!match?.[1]) return null;
  const binary = atob(match[1].replace(/\s+/g, ""));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const algorithm = [
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01,
    0x01, 0x05, 0x00,
  ];
  const octetString = [0x04, ...derLength(pkcs1.length)];
  const version = [0x02, 0x01, 0x00];
  const contentLength =
    version.length + algorithm.length + octetString.length + pkcs1.length;
  return Uint8Array.from([
    0x30,
    ...derLength(contentLength),
    ...version,
    ...algorithm,
    ...octetString,
    ...pkcs1,
  ]);
}

export async function importGitHubAppKey(pem: string): Promise<CryptoKey> {
  const normalized = pem.includes("-----BEGIN")
    ? pem
    : (() => {
        try {
          return atob(pem.replace(/\s+/g, ""));
        } catch {
          return pem;
        }
      })();
  const pkcs8 =
    pemBody(normalized, "PRIVATE KEY") ??
    (() => {
      const pkcs1 = pemBody(normalized, "RSA PRIVATE KEY");
      return pkcs1 ? pkcs1ToPkcs8(pkcs1) : null;
    })();
  if (!pkcs8) {
    throw new GitHubMintError(
      "app_auth_failed",
      "The GitHub App private key is not a valid PEM",
    );
  }
  return crypto.subtle.importKey(
    "pkcs8",
    pkcs8.buffer as ArrayBuffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export async function gitHubAppJwt(
  appId: number,
  key: CryptoKey,
): Promise<string> {
  const encoder = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(
    encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
  );
  const payload = base64UrlEncode(
    encoder.encode(
      JSON.stringify({
        iat: now - APP_JWT_BACKDATE_SECONDS,
        exp: now + APP_JWT_TTL_SECONDS,
        iss: String(appId),
      }),
    ),
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

function retryAfterSeconds(response: Response): number | undefined {
  const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
  if (Number.isFinite(retryAfter)) {
    return Math.min(Math.max(retryAfter, 1), 600);
  }
  const reset = Number.parseInt(
    response.headers.get("x-ratelimit-reset") ?? "",
    10,
  );
  if (
    response.headers.get("x-ratelimit-remaining") === "0" &&
    Number.isFinite(reset)
  ) {
    return Math.min(
      Math.max(reset - Math.floor(Date.now() / 1000), 1),
      600,
    );
  }
  return undefined;
}

export interface MintedInstallationToken {
  token: string;
  expiresAt: string;
  /** What a token narrowed to repositories is for, as GitHub resolved the names. Absent for one that is not narrowed. */
  repositories?: MintedRepository[];
}

export interface GitHubInstallationSummary {
  installationId: number;
  accountId: number;
  accountLogin: string;
  accountType: string;
  repositorySelection: "all" | "selected";
  suspended: boolean;
  appId: number;
  /** What the installation grants the App (`GET /app/installations/{id}` only). */
  permissions?: Record<string, string>;
}

export async function exchangeGitHubUserCode(input: {
  clientId: string;
  clientSecret: string;
  code: string;
}): Promise<string> {
  let response: Response;
  try {
    response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": GITHUB_USER_AGENT,
      },
      body: new URLSearchParams({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        code: input.code,
      }),
    });
  } catch {
    throw new GitHubMintError("github_unavailable", "GitHub is unreachable", {
      retryable: true,
    });
  }
  if (notNow(response)) {
    throw new GitHubMintError("github_unavailable", `GitHub's sign-in failed with ${response.status}`, { retryable: true });
  }
  const body = (await response.json().catch(() => null)) as {
    access_token?: unknown;
  } | null;
  if (!response.ok || typeof body?.access_token !== "string") {
    throw new GitHubMintError(
      "app_auth_failed",
      "GitHub rejected the installation authorization",
    );
  }
  return body.access_token;
}

/** The headers of a call to GitHub's API. */
export function gitHubHeaders(authorization: string): Record<string, string> {
  return {
    authorization,
    accept: "application/vnd.github+json",
    "user-agent": GITHUB_USER_AGENT,
    "x-github-api-version": GITHUB_API_VERSION,
  };
}

/** How long a token's end is waited for: a person is waiting for what they took away. */
const REVOKE_TIMEOUT_MS = 5_000;

/** Ends an installation token before its hour. True when it no longer works, also when it had ended before; never throws. Asked once more when GitHub fails or does not answer. */
export async function revokeInstallationToken(token: string): Promise<boolean> {
  return (await revokeOnce(token)) ?? (await revokeOnce(token)) ?? false;
}

/** Null when asking again may help. */
async function revokeOnce(token: string): Promise<boolean | null> {
  try {
    const response = await fetch(`${GITHUB_API}/installation/token`, { method: "DELETE", headers: gitHubHeaders(`Bearer ${token}`), signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS) });
    await response.body?.cancel();
    if (response.status >= 500) return null;
    return response.status === 204 || response.status === 401;
  } catch {
    return null;
  }
}

export async function getGitHubInstallation(
  appJwt: string,
  installationId: number,
): Promise<GitHubInstallationSummary> {
  let response: Response;
  try {
    response = await fetch(`${GITHUB_API}/app/installations/${installationId}`, {
      headers: gitHubHeaders(`Bearer ${appJwt}`),
    });
  } catch {
    throw new GitHubMintError("github_unavailable", "GitHub is unreachable", {
      retryable: true,
    });
  }
  if (response.status === 404) {
    throw new GitHubMintError(
      "installation_not_found",
      "The GitHub installation no longer exists",
    );
  }
  if (response.status === 401) {
    throw new GitHubMintError("app_auth_failed", "GitHub rejected the App credential");
  }
  if (!response.ok) {
    throw new GitHubMintError(
      notNow(response) ? "github_unavailable" : "mint_failed",
      `GitHub installation lookup failed with ${response.status}`,
      { retryable: notNow(response) },
    );
  }
  const body = (await response.json()) as {
    id?: unknown;
    app_id?: unknown;
    account?: { id?: unknown; login?: unknown; type?: unknown };
    repository_selection?: unknown;
    suspended_at?: unknown;
    permissions?: unknown;
  };
  if (
    typeof body.id !== "number" ||
    typeof body.app_id !== "number" ||
    typeof body.account?.id !== "number" ||
    typeof body.account.login !== "string"
  ) {
    throw new GitHubMintError(
      "mint_failed",
      "GitHub returned an invalid installation response",
    );
  }
  return {
    installationId: body.id,
    appId: body.app_id,
    accountId: body.account.id,
    accountLogin: body.account.login,
    accountType:
      typeof body.account.type === "string" ? body.account.type : "",
    repositorySelection:
      body.repository_selection === "selected" ? "selected" : "all",
    suspended: typeof body.suspended_at === "string",
    permissions: grantedPermissions(body.permissions),
  };
}

/** An App GitHub made from a manifest, with the three secrets it tells once. */
export interface ConvertedGitHubApp {
  id: number;
  slug: string;
  name: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  webhookSecret: string | null;
  owner: { id: number; login: string; type: string };
  permissions: Record<string, string>;
  /** Whether others can install it. Null where GitHub does not say: its documentation does not name this field. */
  public: boolean | null;
}

/**
 * The App behind the code GitHub's manifest page came back with. Asked once more when GitHub fails or does not answer:
 * the code is good for an hour. Null when GitHub has no such code, or none any more.
 */
export async function convertGitHubManifest(code: string): Promise<ConvertedGitHubApp | null> {
  const ask = async (): Promise<Response | null> => {
    try {
      const response = await fetch(`${GITHUB_API}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: "POST",
        headers: { accept: "application/vnd.github+json", "user-agent": GITHUB_USER_AGENT, "x-github-api-version": GITHUB_API_VERSION },
      });
      return notNow(response) ? null : response;
    } catch {
      return null;
    }
  };
  const response = (await ask()) ?? (await ask());
  if (!response) throw new GitHubMintError("github_unavailable", "GitHub is unreachable", { retryable: true });
  if (!response.ok) return null;
  const body = (await response.json()) as Record<string, unknown> & { owner?: Record<string, unknown> };
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const [privateKey, clientId, clientSecret, slug] = [text(body.pem), text(body.client_id), text(body.client_secret), text(body.slug)];
  if (typeof body.id !== "number" || typeof body.owner?.id !== "number" || !privateKey || !clientId || !clientSecret || !slug) {
    throw new GitHubMintError("mint_failed", "GitHub returned an invalid App");
  }
  return {
    id: body.id,
    slug,
    name: text(body.name) || slug,
    clientId,
    clientSecret,
    privateKey,
    webhookSecret: text(body.webhook_secret) || null,
    owner: { id: body.owner.id, login: text(body.owner.login), type: text(body.owner.type) },
    permissions: grantedPermissions(body.permissions),
    public: typeof body.public === "boolean" ? body.public : null,
  };
}

/** GitHub fails, or asks to be asked later: the same may work at another time. An answer that used up the limit is one. */
const notNow = (response: Response) => !response.ok && (response.status >= 500 || response.status === 429 || retryAfterSeconds(response) !== undefined);

/** Where GitHub sends an App's webhooks. Null when it has no address. */
export async function getGitHubAppHook(appJwt: string): Promise<string | null> {
  const response = await fetch(`${GITHUB_API}/app/hook/config`, { headers: gitHubHeaders(`Bearer ${appJwt}`) }).catch(() => null);
  if (!response || notNow(response)) throw new GitHubMintError("github_unavailable", "GitHub is unreachable", { retryable: true });
  if (response.status === 401) throw new GitHubMintError("app_auth_failed", "GitHub rejected the App credential");
  if (!response.ok) throw new GitHubMintError("mint_failed", `GitHub's answer about the App's webhook was ${response.status}`);
  const { url } = (await response.json()) as { url?: unknown };
  return typeof url === "string" && url ? url : null;
}

/**
 * Takes a private App out of every account it is installed in, which is one at the most. `refused`: GitHub will not do
 * it for this key, now or later; `unanswered`: it may at another time.
 */
export async function uninstallGitHubApp(appJwt: string): Promise<"uninstalled" | "refused" | "unanswered"> {
  const ask = async (method: string, path: string): Promise<Response | null> => {
    try {
      const response = await fetch(`${GITHUB_API}/app/installations${path}`, { method, headers: gitHubHeaders(`Bearer ${appJwt}`) });
      return notNow(response) ? null : response;
    } catch {
      return null;
    }
  };
  const listed = await ask("GET", "");
  if (!listed) return "unanswered";
  // The App itself is gone: so is what it was installed in.
  if (listed.status === 404) return "uninstalled";
  if (!listed.ok) return "refused";
  for (const { id } of (await listed.json()) as { id: number }[]) {
    const gone = await ask("DELETE", `/${id}`);
    if (!gone) return "unanswered";
    if (!gone.ok && gone.status !== 404) return "refused";
  }
  return "uninstalled";
}

function grantedPermissions(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export async function getGitHubUserInstallation(
  userToken: string,
  installationId: number,
): Promise<GitHubInstallationSummary> {
  let response: Response;
  try {
    response = await fetch(`${GITHUB_API}/user/installations/${installationId}`, {
      headers: gitHubHeaders(`Bearer ${userToken}`),
    });
  } catch {
    throw new GitHubMintError("github_unavailable", "GitHub is unreachable", {
      retryable: true,
    });
  }
  if (response.status === 404 || response.status === 403) {
    throw new GitHubMintError(
      "installation_not_found",
      "The authorizing GitHub user cannot access this installation",
    );
  }
  if (!response.ok) {
    throw new GitHubMintError(
      response.status >= 500 ? "github_unavailable" : "app_auth_failed",
      `GitHub user installation lookup failed with ${response.status}`,
      { retryable: response.status >= 500 },
    );
  }
  const body = (await response.json()) as {
    id?: unknown;
    app_id?: unknown;
    account?: { id?: unknown; login?: unknown; type?: unknown };
    repository_selection?: unknown;
    suspended_at?: unknown;
  };
  if (
    typeof body.id !== "number" ||
    typeof body.app_id !== "number" ||
    typeof body.account?.id !== "number" ||
    typeof body.account.login !== "string"
  ) {
    throw new GitHubMintError(
      "app_auth_failed",
      "GitHub returned an invalid authorized installation response",
    );
  }
  return {
    installationId: body.id,
    appId: body.app_id,
    accountId: body.account.id,
    accountLogin: body.account.login,
    accountType:
      typeof body.account.type === "string" ? body.account.type : "",
    repositorySelection:
      body.repository_selection === "selected" ? "selected" : "all",
    suspended: typeof body.suspended_at === "string",
  };
}

export async function listGitHubUserInstallations(
  userToken: string,
): Promise<GitHubInstallationSummary[]> {
  let response: Response;
  try {
    response = await fetch(`${GITHUB_API}/user/installations?per_page=100`, {
      headers: gitHubHeaders(`Bearer ${userToken}`),
    });
  } catch {
    throw new GitHubMintError("github_unavailable", "GitHub is unreachable", {
      retryable: true,
    });
  }
  if (!response.ok) {
    throw new GitHubMintError(
      notNow(response) ? "github_unavailable" : "app_auth_failed",
      `GitHub user installation listing failed with ${response.status}`,
      { retryable: notNow(response) },
    );
  }
  const body = (await response.json()) as {
    installations?: Array<{
      id?: unknown;
      app_id?: unknown;
      account?: { id?: unknown; login?: unknown; type?: unknown };
      repository_selection?: unknown;
      suspended_at?: unknown;
    }>;
  };
  if (!Array.isArray(body.installations)) {
    throw new GitHubMintError(
      "app_auth_failed",
      "GitHub returned an invalid installation list",
    );
  }
  return body.installations.flatMap((installation) => {
    if (
      typeof installation.id !== "number" ||
      typeof installation.app_id !== "number" ||
      typeof installation.account?.id !== "number" ||
      typeof installation.account.login !== "string"
    ) {
      return [];
    }
    return [{
      installationId: installation.id,
      appId: installation.app_id,
      accountId: installation.account.id,
      accountLogin: installation.account.login,
      accountType:
        typeof installation.account.type === "string"
          ? installation.account.type
          : "",
      repositorySelection:
        installation.repository_selection === "selected" ? "selected" : "all",
      suspended: typeof installation.suspended_at === "string",
    }];
  });
}

export async function waitForGitHubUserInstallation(
  userToken: string,
  installationId: number,
  options: { attempts?: number; initialDelayMs?: number } = {},
): Promise<GitHubInstallationSummary> {
  const attempts = Math.max(1, options.attempts ?? 5);
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? 250);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const installation = (await listGitHubUserInstallations(userToken)).find(
      (candidate) => candidate.installationId === installationId,
    );
    if (installation) return installation;
    if (attempt + 1 < attempts) {
      await new Promise((resolve) =>
        setTimeout(resolve, initialDelayMs * 2 ** attempt),
      );
    }
  }
  throw new GitHubMintError(
    "installation_not_found",
    "The authorizing GitHub user cannot access this installation",
  );
}

function mintedRepositories(answered: unknown): MintedRepository[] {
  if (!Array.isArray(answered)) return [];
  return answered.flatMap((r: { id?: unknown; full_name?: unknown } | null) =>
    typeof r?.id === "number" && typeof r.full_name === "string" ? [{ id: r.id, fullName: r.full_name }] : [],
  );
}

export async function mintGitHubInstallationToken(input: {
  appJwt: string;
  installationId: number;
  /** Omitted: every permission the installation grants. */
  permissions?: GitHubPermissions;
  /** Bare repository names within the installation's account; omitted: all it grants. */
  repositories?: string[];
  /** The same by GitHub's ids, which stay when a repository is renamed and are never another's. */
  repositoryIds?: number[];
}): Promise<MintedInstallationToken> {
  // GitHub reads an empty list as every repository the installation grants.
  if (input.repositoryIds?.length === 0) throw new GitHubMintError("mint_failed", "A token for named repositories needs at least one");
  let response: Response;
  try {
    response = await fetch(
      `${GITHUB_API}/app/installations/${input.installationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.appJwt}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": GITHUB_USER_AGENT,
          "x-github-api-version": GITHUB_API_VERSION,
        },
        body: JSON.stringify({
          ...(input.permissions ? { permissions: input.permissions } : {}),
          ...(input.repositories?.length ? { repositories: input.repositories } : {}),
          ...(input.repositoryIds ? { repository_ids: input.repositoryIds } : {}),
        }),
      },
    );
  } catch {
    throw new GitHubMintError("github_unavailable", "GitHub is unreachable", {
      retryable: true,
    });
  }
  if (response.status === 201) {
    const body = (await response.json()) as {
      token?: unknown;
      expires_at?: unknown;
      repositories?: unknown;
    };
    if (typeof body.token !== "string" || typeof body.expires_at !== "string") {
      throw new GitHubMintError(
        "mint_failed",
        "GitHub returned an invalid installation token response",
      );
    }
    const repositories = input.repositories?.length || input.repositoryIds ? mintedRepositories(body.repositories) : [];
    return { token: body.token, expiresAt: body.expires_at, ...(repositories.length ? { repositories } : {}) };
  }
  if (response.status === 401) {
    throw new GitHubMintError(
      "app_auth_failed",
      "GitHub rejected the App credential",
    );
  }
  if (response.status === 404) {
    throw new GitHubMintError(
      "installation_not_found",
      "The GitHub installation no longer exists",
    );
  }
  if (response.status === 403) {
    const retryAfter = retryAfterSeconds(response);
    if (retryAfter !== undefined) {
      throw new GitHubMintError(
        "mint_rate_limited",
        "GitHub rate limited installation token creation",
        { retryable: true, retryAfterSeconds: retryAfter },
      );
    }
    throw new GitHubMintError(
      "installation_suspended",
      "The GitHub installation is unavailable or suspended",
    );
  }
  if (response.status === 422) {
    throw new GitHubMintError(
      "github_permission_missing",
      "The installation has not granted a requested permission",
    );
  }
  throw new GitHubMintError(
    response.status >= 500 ? "github_unavailable" : "mint_failed",
    `GitHub installation token creation failed with ${response.status}`,
    { retryable: response.status >= 500 },
  );
}

export interface GitHubRepositorySummary {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  archived: boolean;
  /**
   * Only with `details: true` (the computer's repository index, work 056);
   * the public repository-listing routes leave them out.
   */
  description?: string;
  language?: string;
  pushedAt?: string;
}

export interface GitHubRepositoryPage {
  repositories: GitHubRepositorySummary[];
  /** The next page, or `null` when this page ends the installation's grant. */
  nextCursor: string | null;
}

/** At most this many repositories per page, GitHub's own ceiling. */
export const GITHUB_REPOSITORY_PAGE_LIMIT = 100;

/**
 * The page a cursor names. Cursors are opaque to callers; here they are the
 * one-based page number GitHub pages the installation grant by. Anything
 * else is refused rather than read as page one, so a corrupted cursor cannot
 * silently restart a traversal.
 */
export function parseGitHubRepositoryCursor(cursor: string | null): number | null {
  if (cursor === null || cursor === "") return 1;
  if (!/^[1-9][0-9]{0,5}$/.test(cursor)) return null;
  return Number.parseInt(cursor, 10);
}

/**
 * Reads one page of the repositories an installation token can reach, live
 * from GitHub. The token is the caller's: minted for this read with
 * `metadata: read`, never stored. GitHub's selection is the boundary; the
 * page is what it says right now, so a changed selection shows on the next
 * read.
 */
export async function listGitHubInstallationRepositories(input: {
  token: string;
  page: number;
  perPage: number;
  details?: boolean;
}): Promise<GitHubRepositoryPage> {
  const perPage = Math.min(Math.max(input.perPage, 1), GITHUB_REPOSITORY_PAGE_LIMIT);
  const url = new URL(`${GITHUB_API}/installation/repositories`);
  url.searchParams.set("per_page", String(perPage));
  url.searchParams.set("page", String(input.page));
  let response: Response;
  try {
    response = await fetch(url, {
      headers: gitHubHeaders(`Bearer ${input.token}`),
    });
  } catch {
    throw new GitHubMintError("github_unavailable", "GitHub is unreachable", {
      retryable: true,
    });
  }
  if (!response.ok) {
    throw new GitHubMintError(
      "github_unavailable",
      `GitHub repository listing failed with ${response.status}`,
      { retryable: response.status >= 500 },
    );
  }
  const body = (await response.json().catch(() => null)) as {
    total_count?: unknown;
    repositories?: unknown;
  } | null;
  if (
    !body ||
    typeof body.total_count !== "number" ||
    !Array.isArray(body.repositories)
  ) {
    throw new GitHubMintError(
      "github_unavailable",
      "GitHub returned an invalid repository listing",
    );
  }
  const repositories = body.repositories.flatMap((value: unknown) => {
    const repository = value as {
      id?: unknown;
      full_name?: unknown;
      private?: unknown;
      default_branch?: unknown;
      archived?: unknown;
      description?: unknown;
      language?: unknown;
      pushed_at?: unknown;
    };
    if (
      typeof repository.id !== "number" ||
      typeof repository.full_name !== "string"
    ) {
      return [];
    }
    return [{
      id: repository.id,
      fullName: repository.full_name,
      private: repository.private === true,
      defaultBranch:
        typeof repository.default_branch === "string"
          ? repository.default_branch
          : "",
      archived: repository.archived === true,
      ...(input.details && typeof repository.description === "string" && repository.description
        ? { description: repository.description }
        : {}),
      ...(input.details && typeof repository.language === "string" && repository.language
        ? { language: repository.language }
        : {}),
      ...(input.details && typeof repository.pushed_at === "string" ? { pushedAt: repository.pushed_at } : {}),
    }];
  });
  return {
    repositories,
    nextCursor:
      input.page * perPage < body.total_count ? String(input.page + 1) : null,
  };
}

export interface GitHubBranchSummary {
  name: string;
  commitSha: string;
}

async function gitHubJson<T>(
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${GITHUB_API}${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...gitHubHeaders(`Bearer ${token}`),
        ...(init.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    throw new GitHubMintError("github_unavailable", "GitHub is unreachable", {
      retryable: true,
    });
  }
  if (response.status === 404) {
    throw new GitHubMintError(
      "installation_not_found",
      "GitHub could not find the requested repository resource",
    );
  }
  if (!response.ok) {
    throw new GitHubMintError(
      "github_unavailable",
      `GitHub request failed with ${response.status}`,
      { retryable: response.status >= 500, status: response.status },
    );
  }
  if (response.status === 204) return undefined as T;
  try {
    return (await response.json()) as T;
  } catch {
    throw new GitHubMintError(
      "github_unavailable",
      "GitHub returned a malformed response",
      { retryable: true },
    );
  }
}

const GITHUB_BRANCH_PAGE_SIZE = 100;
const GITHUB_BRANCH_PAGE_LIMIT = 10;

/**
 * Branches of a repository the token can read (`metadata: read`), following
 * GitHub's pages up to `GITHUB_BRANCH_PAGE_LIMIT` (1000 branches).
 */
export async function listGitHubRepositoryBranches(input: {
  token: string;
  fullName: string;
}): Promise<GitHubBranchSummary[]> {
  const branches: GitHubBranchSummary[] = [];
  for (let page = 1; page <= GITHUB_BRANCH_PAGE_LIMIT; page++) {
    const body = await gitHubJson<unknown>(
      input.token,
      `/repos/${input.fullName}/branches?per_page=${String(GITHUB_BRANCH_PAGE_SIZE)}&page=${String(page)}`,
    );
    if (!Array.isArray(body)) {
      throw new GitHubMintError(
        "github_unavailable",
        "GitHub returned an invalid branch listing",
      );
    }
    for (const value of body as unknown[]) {
      const branch = value as { name?: unknown; commit?: { sha?: unknown } };
      if (typeof branch.name === "string" && typeof branch.commit?.sha === "string") {
        branches.push({ name: branch.name, commitSha: branch.commit.sha });
      }
    }
    if (body.length < GITHUB_BRANCH_PAGE_SIZE) break;
  }
  return branches;
}

export interface GitHubRepositoryIdentity {
  id: number;
  fullName: string;
  defaultBranch: string;
}

/** The repository GitHub knows under `fullName`, as the token sees it. */
export async function getGitHubRepository(input: {
  token: string;
  fullName: string;
}): Promise<GitHubRepositoryIdentity> {
  const body = await gitHubJson<{
    id?: unknown;
    full_name?: unknown;
    default_branch?: unknown;
  }>(input.token, `/repos/${input.fullName}`);
  if (typeof body.id !== "number" || typeof body.full_name !== "string") {
    throw new GitHubMintError(
      "github_unavailable",
      "GitHub returned an invalid repository",
    );
  }
  return {
    id: body.id,
    fullName: body.full_name,
    defaultBranch:
      typeof body.default_branch === "string" ? body.default_branch : "",
  };
}

/** The commit currently at the tip of a branch. */
export async function getGitHubBranchHead(input: {
  token: string;
  fullName: string;
  branch: string;
}): Promise<GitHubBranchSummary> {
  const body = await gitHubJson<{ name?: unknown; commit?: { sha?: unknown } }>(
    input.token,
    `/repos/${input.fullName}/branches/${encodeURIComponent(input.branch)}`,
  );
  if (typeof body.name !== "string" || typeof body.commit?.sha !== "string") {
    throw new GitHubMintError(
      "github_unavailable",
      "GitHub returned an invalid branch",
    );
  }
  return { name: body.name, commitSha: body.commit.sha };
}

/** The current head commit of a pull request (`pull_requests: read`). */
export async function getGitHubPullRequestHead(input: {
  token: string;
  fullName: string;
  pullRequestNumber: number;
}): Promise<{ commitSha: string; state: string }> {
  const body = await gitHubJson<{ state?: unknown; head?: { sha?: unknown } }>(
    input.token,
    `/repos/${input.fullName}/pulls/${String(input.pullRequestNumber)}`,
  );
  if (typeof body.state !== "string" || typeof body.head?.sha !== "string") {
    throw new GitHubMintError(
      "github_unavailable",
      "GitHub returned an invalid pull request",
    );
  }
  return { commitSha: body.head.sha, state: body.state };
}

/** Posts a comment on a pull request (`pull_requests: write`). */
export async function createGitHubPullRequestComment(input: {
  token: string;
  fullName: string;
  pullRequestNumber: number;
  body: string;
}): Promise<void> {
  await gitHubJson(
    input.token,
    `/repos/${input.fullName}/issues/${String(input.pullRequestNumber)}/comments`,
    { method: "POST", body: { body: input.body } },
  );
}

export interface GitHubCheckRunOutput {
  title: string;
  summary?: string;
}

/** The id of the check run created on a commit (`checks: write`). */
export async function createGitHubCheckRun(input: {
  token: string;
  fullName: string;
  headSha: string;
  name: string;
  status?: "queued" | "completed";
  conclusion?: "skipped" | "failure";
  detailsUrl?: string;
  output: GitHubCheckRunOutput;
}): Promise<number | null> {
  const body = await gitHubJson<{ id?: unknown }>(
    input.token,
    `/repos/${input.fullName}/check-runs`,
    {
      method: "POST",
      body: {
        name: input.name,
        head_sha: input.headSha,
        status: input.status ?? "queued",
        ...(input.conclusion ? { conclusion: input.conclusion } : {}),
        ...(input.status === "completed"
          ? { completed_at: new Date().toISOString() }
          : {}),
        ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}),
        output: {
          title: input.output.title,
          summary: input.output.summary ?? "",
        },
      },
    },
  );
  return typeof body.id === "number" ? body.id : null;
}

/** Mirrors a build's state onto its check run (`checks: write`). */
export async function updateGitHubCheckRun(input: {
  token: string;
  fullName: string;
  checkRunId: number;
  status: "queued" | "in_progress" | "completed";
  conclusion?:
    | "success"
    | "failure"
    | "neutral"
    | "cancelled"
    | "skipped";
  detailsUrl?: string;
  output: GitHubCheckRunOutput;
}): Promise<void> {
  await gitHubJson(
    input.token,
    `/repos/${input.fullName}/check-runs/${String(input.checkRunId)}`,
    {
      method: "PATCH",
      body: {
        status: input.status,
        ...(input.status === "in_progress"
          ? { started_at: new Date().toISOString() }
          : {}),
        ...(input.status === "completed"
          ? { completed_at: new Date().toISOString() }
          : {}),
        ...(input.conclusion ? { conclusion: input.conclusion } : {}),
        ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}),
        output: {
          title: input.output.title,
          summary: input.output.summary ?? "",
        },
      },
    },
  );
}

const GITHUB_PULL_FILES_PAGE_SIZE = 100;
/** The pulls API stops listing after 3000 files. */
const GITHUB_PULL_FILES_PAGE_LIMIT = 30;

/** Files a pull request changes (`pull_requests: read`). */
export async function listGitHubPullRequestFiles(input: {
  token: string;
  fullName: string;
  pullRequestNumber: number;
}): Promise<string[]> {
  const files: string[] = [];
  for (let page = 1; page <= GITHUB_PULL_FILES_PAGE_LIMIT; page++) {
    const body = await gitHubJson<unknown>(
      input.token,
      `/repos/${input.fullName}/pulls/${String(input.pullRequestNumber)}/files?per_page=${String(GITHUB_PULL_FILES_PAGE_SIZE)}&page=${String(page)}`,
    );
    if (!Array.isArray(body)) {
      throw new GitHubMintError(
        "github_unavailable",
        "GitHub returned an invalid pull request file listing",
      );
    }
    for (const value of body as unknown[]) {
      const file = value as { filename?: unknown };
      if (typeof file.filename === "string") files.push(file.filename);
    }
    if (body.length < GITHUB_PULL_FILES_PAGE_SIZE) break;
  }
  return files;
}

// ── Self-hosted runners for CI (work 168) ───────────────────────────────────

/**
 * The CI router's token: the organization's self-hosted runners and nothing
 * else. These permissions are the App's, never an agent's: they stay out of
 * `GITHUB_PERMISSION_KEYS` and `AGENT_GITHUB_PERMISSIONS`.
 */
export const RUNNER_GITHUB_PERMISSIONS: Readonly<GitHubPermissions> = Object.freeze({
  organization_self_hosted_runners: "write",
  metadata: "read",
});

/** A token for the runner calls below; GitHub answers 422 until an admin approves the runner permission. */
export function mintGitHubRunnerToken(input: {
  appJwt: string;
  installationId: number;
}): Promise<MintedInstallationToken> {
  return mintGitHubInstallationToken({
    appJwt: input.appJwt,
    installationId: input.installationId,
    permissions: { ...RUNNER_GITHUB_PERMISSIONS },
  });
}

/** The runner group CI registers its runners in. */
export const CI_RUNNER_GROUP = "opencomputer";
const GITHUB_RUNNER_GROUP_PAGE_SIZE = 100;
const GITHUB_RUNNER_GROUP_PAGE_LIMIT = 10;

export interface GitHubRunnerGroup {
  id: number;
  name: string;
  visibility: string;
  allowsPublicRepositories: boolean;
}

function runnerGroup(value: unknown): GitHubRunnerGroup | null {
  const group = value as {
    id?: unknown;
    name?: unknown;
    visibility?: unknown;
    allows_public_repositories?: unknown;
  } | null;
  if (typeof group?.id !== "number" || typeof group.name !== "string") return null;
  return {
    id: group.id,
    name: group.name,
    visibility: typeof group.visibility === "string" ? group.visibility : "",
    allowsPublicRepositories: group.allows_public_repositories === true,
  };
}

/** The organization's runner group `id` (GitHub's Default group is id 1). */
export async function getGitHubRunnerGroup(input: {
  token: string;
  org: string;
  id: number;
}): Promise<GitHubRunnerGroup> {
  const group = runnerGroup(
    await gitHubJson<unknown>(
      input.token,
      `/orgs/${encodeURIComponent(input.org)}/actions/runner-groups/${String(input.id)}`,
    ),
  );
  if (!group) {
    throw new GitHubMintError(
      "github_unavailable",
      "GitHub returned an invalid runner group",
    );
  }
  return group;
}

/** The organization's runner group named `name`, or null. */
export async function findGitHubRunnerGroup(input: {
  token: string;
  org: string;
  name?: string;
}): Promise<GitHubRunnerGroup | null> {
  const name = input.name ?? CI_RUNNER_GROUP;
  for (let page = 1; page <= GITHUB_RUNNER_GROUP_PAGE_LIMIT; page++) {
    const body = await gitHubJson<{ runner_groups?: unknown }>(
      input.token,
      `/orgs/${encodeURIComponent(input.org)}/actions/runner-groups?per_page=${String(GITHUB_RUNNER_GROUP_PAGE_SIZE)}&page=${String(page)}`,
    );
    if (!Array.isArray(body?.runner_groups)) {
      throw new GitHubMintError(
        "github_unavailable",
        "GitHub returned an invalid runner group listing",
      );
    }
    for (const value of body.runner_groups as unknown[]) {
      const group = runnerGroup(value);
      if (group?.name === name) return group;
    }
    if (body.runner_groups.length < GITHUB_RUNNER_GROUP_PAGE_SIZE) break;
  }
  return null;
}

/**
 * The organization's CI runner group, created when missing: visible to all
 * of the organization's private repositories, never to public ones (a public
 * repository's pull requests would run strangers' code on the computer).
 */
export async function ensureGitHubRunnerGroup(input: {
  token: string;
  org: string;
  name?: string;
}): Promise<GitHubRunnerGroup> {
  const name = input.name ?? CI_RUNNER_GROUP;
  const found = await findGitHubRunnerGroup({ ...input, name });
  if (found) return found;
  const created = runnerGroup(
    await gitHubJson<unknown>(
      input.token,
      `/orgs/${encodeURIComponent(input.org)}/actions/runner-groups`,
      {
        method: "POST",
        body: { name, visibility: "all", allows_public_repositories: false },
      },
    ),
  );
  if (!created) {
    throw new GitHubMintError(
      "github_unavailable",
      "GitHub returned an invalid runner group",
    );
  }
  return created;
}

export interface GitHubJitRunner {
  runnerId: number;
  name: string;
  /** Secret: the runner's whole registration, for `run.sh --jitconfig`. */
  encodedJitConfig: string;
}

/** A just-in-time runner for one job: it registers, runs one job and is removed by GitHub. */
export async function generateGitHubJitConfig(input: {
  token: string;
  org: string;
  name: string;
  runnerGroupId: number;
  labels: string[];
  workFolder?: string;
}): Promise<GitHubJitRunner> {
  const body = await gitHubJson<{
    runner?: { id?: unknown; name?: unknown };
    encoded_jit_config?: unknown;
  }>(
    input.token,
    `/orgs/${encodeURIComponent(input.org)}/actions/runners/generate-jitconfig`,
    {
      method: "POST",
      body: {
        name: input.name,
        runner_group_id: input.runnerGroupId,
        labels: input.labels,
        work_folder: input.workFolder ?? "_work",
      },
    },
  );
  if (
    typeof body?.runner?.id !== "number" ||
    typeof body.encoded_jit_config !== "string"
  ) {
    throw new GitHubMintError(
      "github_unavailable",
      "GitHub returned an invalid JIT runner configuration",
    );
  }
  return {
    runnerId: body.runner.id,
    name: typeof body.runner.name === "string" ? body.runner.name : input.name,
    encodedJitConfig: body.encoded_jit_config,
  };
}

/** Removes a runner; false when GitHub no longer has it (a JIT runner removes itself after its job). */
export async function deleteGitHubRunner(input: {
  token: string;
  org: string;
  runnerId: number;
}): Promise<boolean> {
  try {
    await gitHubJson<undefined>(
      input.token,
      `/orgs/${encodeURIComponent(input.org)}/actions/runners/${String(input.runnerId)}`,
      { method: "DELETE" },
    );
    return true;
  } catch (error) {
    if (error instanceof GitHubMintError && error.code === "installation_not_found") return false;
    throw error;
  }
}

export interface GitHubWorkflowJob {
  /** `queued`, `in_progress`, `completed`, `waiting`, `pending`, `requested`. */
  status: string;
  conclusion: string | null;
  runnerId: number | null;
  runnerName: string | null;
}

/** A workflow job's status (`actions: read`); null when GitHub no longer knows it. */
export async function getGitHubWorkflowJob(input: {
  token: string;
  fullName: string;
  jobId: number;
}): Promise<GitHubWorkflowJob | null> {
  try {
    const body = await gitHubJson<{ status?: unknown; conclusion?: unknown; runner_id?: unknown; runner_name?: unknown }>(
      input.token,
      `/repos/${input.fullName}/actions/jobs/${String(input.jobId)}`,
    );
    return {
      status: typeof body.status === "string" ? body.status : "queued",
      conclusion: typeof body.conclusion === "string" ? body.conclusion : null,
      runnerId: typeof body.runner_id === "number" && body.runner_id > 0 ? body.runner_id : null,
      runnerName: typeof body.runner_name === "string" && body.runner_name ? body.runner_name : null,
    };
  } catch (error) {
    if (error instanceof GitHubMintError && error.code === "installation_not_found") return null;
    throw error;
  }
}

/** Verifies GitHub's `X-Hub-Signature-256` over the raw webhook body. */
export async function verifyGitHubWebhookSignature(
  secret: string,
  body: ArrayBuffer,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, body)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const expected = signatureHeader.slice("sha256=".length).toLowerCase();
  if (expected.length !== digest.length) return false;
  let difference = 0;
  for (let index = 0; index < digest.length; index++) {
    difference |= digest.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}
