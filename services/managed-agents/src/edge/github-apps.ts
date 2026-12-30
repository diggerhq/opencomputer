// A published bot's own GitHub App (design 034): the registration the customer creates from our manifest, its secrets,
// and its one installation. It lives in the organization's Account object, beside the installations it is one of.
//
// The three secrets are converted, sealed, used and checked in this file. `GitHubApps` is called over RPC, where each
// public method can be: none of them answers a secret, and the one that signs (`ownAppJwt`) is a function outside it.
// A row holds facts; the state a person sees is read from them (`stateOf`), so that no two can disagree.

import { RpcTarget } from "cloudflare:workers";
import type { BotGitHub, BotGitHubApp, BotGitHubFailure, BotGitHubLeft, BotGitHubState } from "../api-objects/bot-github.js";
import { seal, unseal } from "../crypto/seal.js";
import type { Refusal, Reply } from "../durable/rpc-reply.js";
import { mintId } from "../ids/session-ids.js";
import { type InstallLink, openAddress, sealAddress, sealInstallLink } from "../slack-api/bot-address.js";
import {
  type ConvertedGitHubApp,
  convertGitHubManifest,
  exchangeGitHubUserCode,
  getGitHubAppHook,
  getGitHubInstallation,
  gitHubAppJwt,
  type GitHubInstallationSummary,
  GitHubMintError,
  importGitHubAppKey,
  uninstallGitHubApp,
  verifyGitHubWebhookSignature,
  waitForGitHubUserInstallation,
} from "./github.js";

/** What the App may do, and all it asks for (design 034 section 4). */
const PERMISSIONS = { contents: "write", pull_requests: "write", metadata: "read" } as const;
/** GitHub's own limit on an App's name. */
const NAME_MAX = 34;
/** How long GitHub's code for a created App is good. */
const CREATE_WITHIN_MS = 60 * 60_000;
/** A suspended App, or one whose key was refused, is asked about when its owner looks, this often at the most. */
const RECHECK_MS = 60_000;
/** An uninstall GitHub did not answer is tried again after 1, 2, 4 … minutes and at least every 6 hours: for two days. */
const UNINSTALL_TRIES = 16;
/** The Account object tells Org itself that a bot acts as another; where that did not go through, again after this. */
const TELL_AGAIN_MS = 60_000;
const uninstallWait = (tries: number) => Math.min(60_000 * 2 ** tries, 6 * 60 * 60_000);

export const GITHUB_APPS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS github_apps (
    id TEXT PRIMARY KEY,
    holder TEXT NOT NULL,
    account_id INTEGER NOT NULL,
    account_login TEXT NOT NULL,
    account_type TEXT NOT NULL,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    since TEXT NOT NULL,
    returns INTEGER NOT NULL DEFAULT 0,
    failure TEXT,
    app_id INTEGER,
    slug TEXT,
    client_id TEXT,
    app_url TEXT,
    private_key TEXT,
    client_secret TEXT,
    webhook_secret TEXT,
    seen_installation INTEGER,
    installation_id TEXT,
    checked_at INTEGER NOT NULL DEFAULT 0,
    removed_at TEXT,
    tries INTEGER NOT NULL DEFAULT 0,
    retry_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS github_apps_holder ON github_apps(holder) WHERE removed_at IS NULL;
  CREATE TABLE IF NOT EXISTS github_identity_untold (bot TEXT PRIMARY KEY, due_at TEXT NOT NULL);
`;

interface AppRow {
  [column: string]: SqlStorageValue;
  /** The attempt: the webhook address and every link name it, and nothing that belonged to an earlier one opens it. */
  id: string;
  /** Whom it acts for: `bot:<id>`, as in `github_installations`. */
  holder: string;
  account_id: number;
  account_login: string;
  account_type: string;
  name: string;
  created_by: string;
  since: string;
  /** The returns from GitHub taken so far: a link is good for the next one only. */
  returns: number;
  failure: string | null;
  app_id: number | null;
  slug: string | null;
  client_id: string | null;
  app_url: string | null;
  private_key: string | null;
  client_secret: string | null;
  webhook_secret: string | null;
  /** The installation its webhook told of before a person came back from GitHub: where to pick up, and proof of nothing. */
  seen_installation: number | null;
  /** The row of `github_installations` it is bound to. A new binding is a new row: the token cache keys on its id. */
  installation_id: string | null;
  checked_at: number;
  /** Removed here. The row stays while GitHub still has to be asked to uninstall it. */
  removed_at: string | null;
  tries: number;
  retry_at: string | null;
}

interface Bound {
  [column: string]: SqlStorageValue;
  id: string;
  github_installation_id: number;
  state: string;
  updated_at: string;
}

export interface GitHubAppsDeps {
  storage(): DurableObjectStorage;
  org(): string;
  /** `BLUE_CHANNEL_ENCRYPTION_KEY`. */
  sealKey(): string | undefined;
  /** Where people and GitHub reach us. */
  origin(): string;
  /** An installation of the organization's, as GitHub tells OpenComputer's App of it. Null when it does not; throws a retryable `GitHubMintError` when it did not answer. */
  orgInstallation(githubInstallationId: number): Promise<GitHubInstallationSummary | null>;
  /** What this installation grants may have changed. */
  grantChanged(githubInstallationId: number): void;
  /** Something of `gitHubAppsDue` is due at another time. */
  dueChanged(): Promise<void>;
  /** Org takes it over: it tells the bot's Computer until that has heard. */
  actsAsAnother(bot: string): Promise<void>;
}

/** Why a click on GitHub did not do it, for the address the person comes back to. */
export type ReturnReason = "invalid_state" | "not_created" | "not_installed" | "other_account" | "unavailable";

type FailureCode = BotGitHubFailure["code"];
/** How an App is not the one our manifest asks for. A row's `failure` is a code, or `not_as_asked:` and one of these. */
const NOT_AS_ASKED = {
  public: "anyone could install it",
  permissions: "it may do more than we asked for",
  webhook: "it reports to another address than ours",
};
const notAsAsked = (how: keyof typeof NOT_AS_ASKED) => `not_as_asked:${how}`;

const holderOf = (bot: string) => `bot:${bot}`;
const botOf = (holder: string) => holder.slice("bot:".length);
const refused = (reason: string, message: string, extra: Record<string, unknown> = {}): Refusal => ({ ok: false, code: "refused", status: 409, reason, message, ...extra });

const rowsOf = (deps: GitHubAppsDeps, where: string, ...values: SqlStorageValue[]) => deps.storage().sql.exec<AppRow>(`SELECT * FROM github_apps WHERE ${where}`, ...values).toArray();
const liveOf = (deps: GitHubAppsDeps, holder: string): AppRow | undefined => rowsOf(deps, "holder = ? AND removed_at IS NULL", holder)[0];
const boundOf = (deps: GitHubAppsDeps, row: AppRow): Bound | undefined =>
  row.installation_id === null ? undefined : deps.storage().sql.exec<Bound>("SELECT id, github_installation_id, state, updated_at FROM github_installations WHERE id = ?", row.installation_id).toArray()[0];

// ------------------------------------------------------------------ what it is now

function stateOf(row: AppRow, bound: Bound | undefined): { state: Exclude<BotGitHubState, "none">; since: string; failure?: string } {
  if (row.failure) return { state: "failed", since: row.since, failure: row.failure };
  if (bound) {
    const since = bound.updated_at;
    return bound.state === "active" || bound.state === "suspended" ? { state: bound.state, since } : { state: "failed", since, failure: "removed_on_github" };
  }
  if (row.app_id !== null) return { state: "awaiting_install", since: row.since };
  const until = Date.parse(row.since) + CREATE_WITHIN_MS;
  return until > Date.now() ? { state: "awaiting_creation", since: row.since } : { state: "failed", since: new Date(until).toISOString(), failure: "expired" };
}

const refusedMeanwhile = (row: AppRow) => `Until then the bot cannot use GitHub in ${row.account_login}.`;

function failureOf(row: AppRow, failure: string): BotGitHubFailure {
  const [code, how] = failure.split(":") as [FailureCode, keyof typeof NOT_AS_ASKED];
  const message = {
    expired: "GitHub did not hand the app over within the hour. If it is among your GitHub Apps, delete it there, then start again.",
    other_account: `The app was created in another GitHub account than ${row.account_login}. Delete it on GitHub, then start again.`,
    not_as_asked: `The app is not as we asked GitHub to make it: ${NOT_AS_ASKED[how]}. Delete it on GitHub, then start again.`,
    no_webhook_secret: "GitHub created the app without a webhook secret, so it could not tell us when the app is removed. Delete it on GitHub, then start again.",
    removed_on_github: `The app was uninstalled on GitHub. Remove it here to go on as OpenComputer or to start again. ${refusedMeanwhile(row)}`,
    key_rejected: `GitHub does not accept the app's key any more. Remove it here to go on as OpenComputer or to start again. ${refusedMeanwhile(row)}`,
  }[code];
  return { code, message };
}

const appOf = (row: AppRow): BotGitHubApp | undefined => (row.app_id === null ? undefined : { id: row.app_id, slug: row.slug!, name: row.name, settingsUrl: row.app_url! });

/** Where whoever owns the registration changes or deletes it. */
const settingsUrl = (owner: ConvertedGitHubApp["owner"], slug: string) =>
  `https://github.com/${owner.type === "Organization" ? `organizations/${encodeURIComponent(owner.login)}/` : ""}settings/apps/${encodeURIComponent(slug)}`;

/** How the App is not what the manifest asks for, as far as its conversion tells. Its webhook address is asked for before it is bound. */
function wrongWith(app: ConvertedGitHubApp, account: number): string | null {
  if (app.owner.id !== account) return "other_account";
  // Where GitHub does not say (null) it is taken for private, as our manifest had it made: GitHub does not document the
  // field, so to refuse then could refuse every App. A public one harms little here: only the installation in this
  // account is ever bound or heard, and nobody else's gives the bot anything.
  if (app.public) return notAsAsked("public");
  const asked: Record<string, string> = PERMISSIONS;
  if (Object.entries(app.permissions).some(([name, level]) => !Object.hasOwn(asked, name) || (level !== "read" && level !== asked[name]))) return notAsAsked("permissions");
  return app.webhookSecret === null ? "no_webhook_secret" : null;
}

/** `acme-releases`: the account, then the bot, in what GitHub allows. The person may change it there. */
export function gitHubAppName(account: string, bot: string): string {
  const plain = (text: string, max: number) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, max).replace(/-+$/, "");
  const name = plain(bot, 18) || "bot";
  const of = plain(account, NAME_MAX - 1 - name.length);
  return of ? `${of}-${name}` : name;
}

// ------------------------------------------------------------------ its secrets

const contextOf = (deps: GitHubAppsDeps, row: AppRow) => `${deps.org()}\0${row.holder}\0${row.id}`;
const secretOf = (deps: GitHubAppsDeps, row: AppRow, sealed: string) => unseal(sealed, deps.sealKey(), "bot-github-app", contextOf(deps, row));

async function jwtOf(deps: GitHubAppsDeps, row: AppRow): Promise<string> {
  try {
    return await gitHubAppJwt(row.app_id!, await importGitHubAppKey(await secretOf(deps, row, row.private_key!)));
  } catch {
    // What went wrong with a key is not repeated: the error could hold a part of it.
    throw new GitHubMintError("app_auth_failed", "The app's key cannot be used");
  }
}

/** The App bound to this row of `github_installations`: by the row, so that what is learned of an App removed meanwhile is not said of the next. */
const byInstallation = (deps: GitHubAppsDeps, installation: string): AppRow | undefined => rowsOf(deps, "installation_id = ? AND removed_at IS NULL", installation)[0];

/** Signs as the App of a bot's `installation` (its row's id). Null when that is bound no more. For the Account object alone. */
export async function ownAppJwt(deps: GitHubAppsDeps, installation: string): Promise<string | null> {
  const row = byInstallation(deps, installation);
  return row ? jwtOf(deps, row) : null;
}

/** Whether GitHub took the App's key, at the last use of it. */
export function ownKeyTaken(deps: GitHubAppsDeps, installation: string, taken: boolean): void {
  const { sql } = deps.storage();
  if (taken) sql.exec("UPDATE github_apps SET failure = NULL WHERE installation_id = ? AND removed_at IS NULL AND failure = 'key_rejected'", installation);
  else sql.exec("UPDATE github_apps SET failure = 'key_rejected', since = ? WHERE installation_id = ? AND removed_at IS NULL AND failure IS NULL", new Date().toISOString(), installation);
}

function installationIs(deps: GitHubAppsDeps, id: string, state: "active" | "suspended" | "deleted"): boolean {
  return deps.storage().sql.exec("UPDATE github_installations SET state = ?, updated_at = ? WHERE id = ? AND state != ?", state, new Date().toISOString(), id, state).rowsWritten > 0;
}

/** Asks GitHub how the bound installation is, and writes that down. What GitHub does not say changes nothing. */
export async function recheckOwn(deps: GitHubAppsDeps, installation: string): Promise<void> {
  const row = byInstallation(deps, installation);
  const bound = row && boundOf(deps, row);
  if (!row || !bound) return;
  deps.storage().sql.exec("UPDATE github_apps SET checked_at = ? WHERE id = ?", Date.now(), row.id);
  try {
    const { suspended } = await getGitHubInstallation(await jwtOf(deps, row), bound.github_installation_id);
    ownKeyTaken(deps, installation, true);
    installationIs(deps, bound.id, suspended ? "suspended" : "active");
  } catch (error) {
    if (!(error instanceof GitHubMintError)) throw error;
    if (error.code === "app_auth_failed") ownKeyTaken(deps, installation, false);
    if (error.code === "installation_not_found") installationIs(deps, bound.id, "deleted");
  }
}

// ------------------------------------------------------------------ taking it out of GitHub

/** One try to uninstall a removed App. What is done, or cannot be, is forgotten with its key. */
async function uninstall(deps: GitHubAppsDeps, row: AppRow): Promise<BotGitHubLeft["github"]> {
  // GitHub never handed it over, or it was not what we asked for: we hold no key, so GitHub cannot be asked where it is.
  let outcome: Awaited<ReturnType<typeof uninstallGitHubApp>> | "none" = "none";
  if (row.private_key) {
    try {
      outcome = await uninstallGitHubApp(await jwtOf(deps, row));
    } catch (error) {
      if (!(error instanceof GitHubMintError)) throw error;
      outcome = "refused";
    }
  }
  const { sql } = deps.storage();
  if (outcome === "unanswered" && row.tries + 1 < UNINSTALL_TRIES) {
    sql.exec("UPDATE github_apps SET tries = tries + 1, retry_at = ? WHERE id = ?", new Date(Date.now() + uninstallWait(row.tries)).toISOString(), row.id);
    return "pending";
  }
  sql.exec("DELETE FROM github_apps WHERE id = ?", row.id);
  console.log(JSON.stringify({ level: "info", event: "bot_github.uninstalled", org: deps.org(), attempt: row.id, outcome }));
  return outcome === "uninstalled" || outcome === "none" ? outcome : "manual";
}

// ------------------------------------------------------------------ whom the bot acts as

/** Written in the step that binds or removes an App, so that no stop after it leaves the bot with what it was handed as another. */
function oweTelling(sql: SqlStorage, bot: string): void {
  sql.exec("INSERT OR REPLACE INTO github_identity_untold (bot, due_at) VALUES (?, ?)", bot, new Date(Date.now() + TELL_AGAIN_MS).toISOString());
}

async function tell(deps: GitHubAppsDeps, bot: string): Promise<void> {
  const { sql } = deps.storage();
  const owed = sql.exec<{ due_at: string }>("SELECT due_at FROM github_identity_untold WHERE bot = ?", bot).toArray()[0];
  if (!owed) return;
  try {
    await deps.actsAsAnother(bot);
    // Not one that was written meanwhile.
    sql.exec("DELETE FROM github_identity_untold WHERE bot = ? AND due_at = ?", bot, owed.due_at);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "bot_github.change_untold", org: deps.org(), bot, name: error instanceof Error ? error.name : typeof error }));
    oweTelling(sql, bot);
  }
}

// ------------------------------------------------------------------ what is due

/** When there is next something to do, for the object's one alarm. */
export const nextGitHubAppsDue = (sql: SqlStorage): string | null =>
  sql.exec<{ at: string | null }>("SELECT MIN(at) AS at FROM (SELECT retry_at AS at FROM github_apps WHERE removed_at IS NOT NULL UNION ALL SELECT due_at FROM github_identity_untold)").one().at;

export async function gitHubAppsDue(deps: GitHubAppsDeps, now: string): Promise<void> {
  // First: it is quick, and an uninstall waits for GitHub.
  for (const { bot } of deps.storage().sql.exec<{ bot: string }>("SELECT bot FROM github_identity_untold WHERE due_at <= ? LIMIT 20", now).toArray()) await tell(deps, bot);
  for (const row of rowsOf(deps, "removed_at IS NOT NULL AND retry_at <= ? LIMIT 20", now)) await uninstall(deps, row);
}

// ------------------------------------------------------------------ the calls

/** What the App's webhook said, as the edge has to know it. */
export type Heard =
  | { result: "unsigned" | "ignored" }
  /** `changed`: what the bot reaches in GitHub may be another now. */
  | { result: "taken"; bot: string; changed: boolean };

export class GitHubApps extends RpcTarget {
  readonly #deps: GitHubAppsDeps;

  constructor(deps: GitHubAppsDeps) {
    super();
    this.#deps = deps;
  }

  /** `linksFor`: the bot's owner, when it is they who ask. */
  async get(bot: string, linksFor: string | null): Promise<BotGitHub> {
    const row = liveOf(this.#deps, holderOf(bot));
    if (!row) return { state: "none" };
    const before = stateOf(row, boundOf(this.#deps, row));
    if (linksFor === null || !(before.state === "suspended" || before.failure === "key_rejected") || Date.now() - row.checked_at < RECHECK_MS) return this.#view(row, linksFor);
    await recheckOwn(this.#deps, row.installation_id!);
    const now = liveOf(this.#deps, row.holder);
    return now ? this.#view(now, linksFor) : { state: "none" };
  }

  /** Starts one, or takes up the one that is under way. Who may ask was asked before. */
  async start(input: { bot: string; name: string; by: string; account?: number }): Promise<Reply<{ made: boolean; github: BotGitHub }>> {
    const holder = holderOf(input.bot);
    const unanswered = await this.#nameOrgAccounts();
    const row = liveOf(this.#deps, holder);
    const now = row && stateOf(row, boundOf(this.#deps, row));
    if (row?.installation_id) return refused("exists", "The bot has a GitHub App. Remove it first.");
    if (row && now!.state !== "failed") {
      if (input.account !== undefined && input.account !== row.account_id) return refused("other_under_way", `An app for ${row.account_login} is under way. Remove it first.`);
      return { ok: true, made: false, github: await this.#view(row, input.by) };
    }
    const { sql } = this.#deps.storage();
    // Which installation acts for the bot is told by GitHub's account id. Beside one of the organization's that has none,
    // the bot could go on through that one where its own App is suspended. GitHub did not tell it: connecting again does.
    const all = this.#nameless();
    const nameless = all.find(({ id }) => !unanswered.has(id));
    if (!nameless && all.length) return { ok: false, code: "unavailable", status: 503, message: "GitHub did not answer. Try again shortly.", retryAfterMs: 5_000 };
    if (nameless) return refused("github_reconnect", `The organization's GitHub connection to ${nameless.login} is from before a bot could have its own app. Connect GitHub again, then start here.`);
    const accounts = sql
      .exec<{ id: number; login: string; type: string }>(
        "SELECT github_account_id AS id, account_login AS login, account_type AS type FROM github_installations WHERE holder = 'org' AND state != 'deleted' AND github_account_id IS NOT NULL ORDER BY account_login",
      )
      .toArray();
    if (accounts.length === 0) return refused("github_not_connected", "Connect GitHub to the organization first.");
    if (input.account === undefined && accounts.length > 1) return refused("account_ambiguous", "Say which GitHub account the app is for.", { accounts: accounts.map(({ id, login }) => ({ id, login })) });
    const account = input.account === undefined ? accounts[0]! : accounts.find((a) => a.id === input.account);
    if (!account) return { ok: false, code: "invalid_request", status: 400, message: "account is the id of a GitHub account the organization has connected.", field: "account" };
    const id = mintId("gha");
    const at = new Date().toISOString();
    this.#deps.storage().transactionSync(() => {
      // One that failed before it was bound. With a key of it we may still have to uninstall it.
      if (row?.private_key) sql.exec("UPDATE github_apps SET removed_at = ?, retry_at = ? WHERE id = ?", at, at, row.id);
      else if (row) sql.exec("DELETE FROM github_apps WHERE id = ?", row.id);
      sql.exec(
        "INSERT INTO github_apps (id, holder, account_id, account_login, account_type, name, created_by, since) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, holder, account.id, account.login, account.type, gitHubAppName(account.login, input.name), input.by, at,
      );
    });
    if (row?.private_key) await this.#deps.dueChanged();
    return { ok: true, made: true, github: await this.#view(liveOf(this.#deps, holder)!, input.by) };
  }

  /** The form our page posts to GitHub: where, and the manifest. Null when this link starts nothing any more. */
  async form(link: InstallLink): Promise<{ action: string; manifest: string; login: string } | null> {
    const row = this.#attempt(link);
    if (!row || row.app_id !== null || row.returns !== link.returns) return null;
    const origin = this.#deps.origin();
    const at = `${origin}/api/managed-agents/github`;
    const address = await sealAddress("github", { org: this.#deps.org(), attempt: row.id }, this.#deps.sealKey());
    const manifest = {
      name: row.name,
      url: origin,
      public: false,
      redirect_url: `${at}/apps/created`,
      callback_urls: [`${at}/apps/installed`],
      // The person who installs it comes back with a code, by which we see that they can see the installation.
      request_oauth_on_install: true,
      // GitHub tells every App of its own installation, unasked.
      hook_attributes: { url: `${at}/webhooks/${address}`, active: true },
      default_events: [],
      default_permissions: PERMISSIONS,
    };
    const owner = row.account_type === "Organization" ? `organizations/${encodeURIComponent(row.account_login)}/` : "";
    return { action: `https://github.com/${owner}settings/apps/new?state=${encodeURIComponent(await this.#link(row, link.by))}`, manifest: JSON.stringify(manifest), login: row.account_login };
  }

  /** The person is back from GitHub with the App created: its secrets are fetched and sealed, and they go on to install it. */
  async created(link: InstallLink, code: string): Promise<{ ok: true; next: string } | { ok: false; reason: ReturnReason }> {
    const row = this.#take(link, "app_id IS NULL");
    if (!row) return { ok: false, reason: "invalid_state" };
    let app: ConvertedGitHubApp | null = null;
    let failure: string | null = "expired";
    let secrets: (string | null)[] = [null, null, null];
    try {
      app = await convertGitHubManifest(code);
      if (app) failure = wrongWith(app, row.account_id);
      const sealed = async (value: string) => seal(value, this.#deps.sealKey(), "bot-github-app", contextOf(this.#deps, row));
      // The secrets of an App we will not use are not kept.
      if (app && !failure) secrets = await Promise.all([app.privateKey, app.clientSecret, app.webhookSecret!].map(sealed));
    } catch (error) {
      if (error instanceof GitHubMintError && error.retryable) return this.#later("created", row);
      // GitHub's code is good once, and may be spent: whatever went wrong, this App's key is not to be had again.
      console.error(JSON.stringify({ level: "error", event: "bot_github.not_taken", org: this.#deps.org(), attempt: row.id, name: error instanceof Error ? error.name : typeof error }));
      failure = "expired";
    }
    // Removed while GitHub was asked: nothing is written, and the App is the person's to delete.
    const written = this.#deps.storage().sql.exec(
      `UPDATE github_apps SET since = ?, failure = ?, app_id = ?, slug = ?, name = ?, client_id = ?, app_url = ?, private_key = ?, client_secret = ?, webhook_secret = ?
        WHERE id = ? AND removed_at IS NULL AND app_id IS NULL`,
      new Date().toISOString(), failure, app?.id ?? null, app?.slug ?? null, app?.name ?? row.name, app?.clientId ?? null, app ? settingsUrl(app.owner, app.slug) : null, ...secrets, row.id,
    ).rowsWritten;
    this.#log("created", row, { outcome: failure ?? "ok" });
    if (!written) return { ok: false, reason: "invalid_state" };
    if (failure) return { ok: false, reason: failure === "other_account" ? "other_account" : "not_created" };
    return { ok: true, next: await this.#installUrl(liveOf(this.#deps, row.holder)!, link.by) };
  }

  /**
   * The person is back with the App installed. GitHub's address names the installation, and anyone can write an
   * address: it counts only when the person's own code shows that they can see it, and that it is this App in this account.
   * `signIn`: GitHub did not answer, and this brings the person back with another code, since theirs may be spent.
   */
  async installed(link: InstallLink, code: string, named: number | null): Promise<{ ok: true } | { ok: false; reason: ReturnReason; signIn?: string }> {
    const row = this.#take(link, "app_id IS NOT NULL AND failure IS NULL AND installation_id IS NULL");
    if (!row) return { ok: false, reason: "invalid_state" };
    const id = named ?? row.seen_installation;
    if (id === null) return { ok: false, reason: "not_installed" };
    let seen: GitHubInstallationSummary;
    try {
      if (!(await this.#reportsToUs(row))) {
        this.#deps.storage().sql.exec("UPDATE github_apps SET failure = ?, since = ? WHERE id = ? AND removed_at IS NULL AND installation_id IS NULL", notAsAsked("webhook"), new Date().toISOString(), row.id);
        this.#log("install_refused", row, { outcome: notAsAsked("webhook") });
        return { ok: false, reason: "not_installed" };
      }
      const userToken = await exchangeGitHubUserCode({ clientId: row.client_id!, clientSecret: await secretOf(this.#deps, row, row.client_secret!), code });
      seen = await waitForGitHubUserInstallation(userToken, id);
    } catch (error) {
      if (!(error instanceof GitHubMintError)) throw error;
      if (error.retryable) {
        // GitHub's sign-in does not name the installation, so it is kept as one its webhook told of: proof of nothing.
        this.#deps.storage().sql.exec("UPDATE github_apps SET seen_installation = ? WHERE id = ? AND installation_id IS NULL", id, row.id);
        const later = this.#later("install_refused", row);
        const now = this.#attempt(link);
        return now ? { ...later, signIn: await this.#installUrl(now, link.by) } : later;
      }
      this.#log("install_refused", row, { outcome: error.code });
      return { ok: false, reason: "not_installed" };
    }
    if (seen.appId !== row.app_id || seen.accountId !== row.account_id) return { ok: false, reason: "other_account" };
    const bound = this.#deps.storage().transactionSync(() => {
      const { sql } = this.#deps.storage();
      const now = new Date().toISOString();
      const installation = `ghi_${crypto.randomUUID().replaceAll("-", "")}`;
      if (!sql.exec("UPDATE github_apps SET installation_id = ? WHERE id = ? AND removed_at IS NULL AND installation_id IS NULL", installation, row.id).rowsWritten) return false;
      sql.exec(
        `INSERT INTO github_installations (id, github_installation_id, holder, github_app_id, github_account_id, account_login, account_type, repository_selection, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        installation, seen.installationId, row.holder, seen.appId, seen.accountId, seen.accountLogin, seen.accountType, seen.repositorySelection, seen.suspended ? "suspended" : "active", now, now,
      );
      oweTelling(sql, link.bot);
      return true;
    });
    this.#log("installed", row, { outcome: bound ? "ok" : "invalid_state" });
    if (bound) {
      // The alarm first, as in `remove`.
      await this.#deps.dueChanged();
      await tell(this.#deps, link.bot);
      await this.#deps.dueChanged();
    }
    return bound ? { ok: true } : { ok: false, reason: "invalid_state" };
  }

  /** It stops acting here at once, whatever GitHub then does. Asked again, it goes on with what GitHub has not done. */
  async remove(bot: string): Promise<BotGitHubLeft> {
    const holder = holderOf(bot);
    const row = liveOf(this.#deps, holder);
    if (row) {
      this.#deps.storage().transactionSync(() => {
        const { sql } = this.#deps.storage();
        if (row.installation_id) {
          sql.exec("DELETE FROM github_installations WHERE id = ?", row.installation_id);
          // Whoever asked tells the Computer at once, for the answer; this is for when they were stopped.
          oweTelling(sql, bot);
        }
        const now = new Date().toISOString();
        sql.exec("UPDATE github_apps SET removed_at = ?, retry_at = ? WHERE id = ?", now, now, row.id);
      });
      this.#log("removed", row, {});
    }
    // The alarm first: were we stopped at GitHub's answer, it is asked again.
    await this.#deps.dueChanged();
    let left: BotGitHubLeft = { removed: true, github: "none" };
    for (const gone of rowsOf(this.#deps, "holder = ? AND removed_at IS NOT NULL ORDER BY removed_at", holder)) {
      const github = await uninstall(this.#deps, gone);
      // Of several, the latest that a person may still have to do something about.
      if ((github === "uninstalled" || github === "none") && (left.github === "pending" || left.github === "manual")) continue;
      const app = appOf(gone);
      left = { removed: true, github, ...(app ? { app } : {}), message: leftMessage(gone, github) };
    }
    await this.#deps.dueChanged();
    return left;
  }

  /** What the App's own webhook says. Only its installation is heard, and only with its own secret. */
  async heard(attempt: string, sent: { event: string; signature: string | null; body: ArrayBuffer }): Promise<Heard> {
    const row = rowsOf(this.#deps, "id = ? AND removed_at IS NULL", attempt)[0];
    // Removed here: GitHub still says that it was uninstalled, and need not say it again.
    if (!row?.webhook_secret) return { result: "ignored" };
    if (!(await verifyGitHubWebhookSignature(await secretOf(this.#deps, row, row.webhook_secret), sent.body, sent.signature))) return { result: "unsigned" };
    const said = parsed(sent.body);
    const id = said?.installation?.id;
    // Read again: it may have been bound or removed while the signature was checked.
    const now = liveOf(this.#deps, row.holder);
    if (now?.id !== row.id || !Number.isSafeInteger(id) || said!.installation!.app_id !== row.app_id) return { result: "ignored" };
    const bot = botOf(row.holder);
    const { sql } = this.#deps.storage();
    const bound = boundOf(this.#deps, now);
    if (!bound) {
      if (sent.event !== "installation" || said!.installation!.account?.id !== row.account_id) return { result: "ignored" };
      if (said!.action === "created") sql.exec("UPDATE github_apps SET seen_installation = ? WHERE id = ?", id!, row.id);
      if (said!.action === "deleted") sql.exec("UPDATE github_apps SET seen_installation = NULL WHERE id = ? AND seen_installation = ?", row.id, id!);
      return { result: "taken", bot, changed: false };
    }
    // Uninstalled and installed again on GitHub is another installation. It is not ours until the owner starts again.
    if (bound.github_installation_id !== id) return { result: "ignored" };
    this.#deps.grantChanged(id);
    if (sent.event === "installation_repositories") {
      const selection = said!.repository_selection === "selected" ? "selected" : "all";
      sql.exec("UPDATE github_installations SET repository_selection = ? WHERE id = ?", selection, bound.id);
      return { result: "taken", bot, changed: true };
    }
    if (sent.event !== "installation") return { result: "ignored" };
    const state = ({ deleted: "deleted", suspend: "suspended", unsuspend: "active" } as const)[said!.action as "deleted" | "suspend" | "unsuspend"];
    // GitHub does not keep an order: what was uninstalled stays so.
    const changed = state !== undefined && bound.state !== "deleted" && installationIs(this.#deps, bound.id, state);
    return { result: "taken", bot, changed };
  }

  // ---------------------------------------------------------------- inside

  async #view(row: AppRow, linksFor: string | null): Promise<BotGitHub> {
    const { state, since, failure } = stateOf(row, boundOf(this.#deps, row));
    const app = appOf(row);
    const attempt = { id: row.id, since, account: { id: row.account_id, login: row.account_login } };
    switch (state) {
      case "awaiting_creation":
        return { ...attempt, state, ...(linksFor === null ? {} : { createUrl: `${this.#deps.origin()}/api/managed-agents/github/apps/create?state=${encodeURIComponent(await this.#link(row, linksFor))}` }) };
      case "awaiting_install":
        return { ...attempt, state, app: app!, ...(linksFor === null ? {} : { installUrl: await this.#installUrl(row, linksFor) }) };
      case "failed":
        return { ...attempt, state, failure: failureOf(row, failure!), ...(app ? { app } : {}) };
      default:
        return { ...attempt, state, app: app! };
    }
  }

  /** The organization's connections from before GitHub's account ids were kept. */
  #nameless() {
    return this.#deps.storage().sql.exec<{ id: string; github_installation_id: number; login: string }>("SELECT id, github_installation_id, account_login AS login FROM github_installations WHERE holder = 'org' AND state != 'deleted' AND github_account_id IS NULL ORDER BY account_login").toArray();
  }

  /** Gives each the id GitHub tells, as connecting it again would. One it does not tell stays as it is. Answers those GitHub did not answer about. */
  async #nameOrgAccounts(): Promise<Set<string>> {
    const unanswered = new Set<string>();
    await Promise.all(this.#nameless().map(async ({ id, github_installation_id }) => {
      const is = await this.#deps.orgInstallation(github_installation_id).catch((error: unknown) => {
        if (!(error instanceof GitHubMintError)) throw error;
        unanswered.add(id);
        return null;
      });
      // Not where the account has another row already: which of the two stays is for connecting again to say.
      if (is) this.#deps.storage().sql.exec("UPDATE OR IGNORE github_installations SET github_app_id = ?, github_account_id = ? WHERE id = ? AND github_account_id IS NULL", is.appId, is.accountId, id);
    }));
    return unanswered;
  }

  /** Whether GitHub sends this App's webhooks to the address its manifest named. */
  async #reportsToUs(row: AppRow): Promise<boolean> {
    const hook = await getGitHubAppHook(await jwtOf(this.#deps, row));
    const ours = `${this.#deps.origin()}/api/managed-agents/github/webhooks/`;
    const address = hook?.startsWith(ours) ? await openAddress("github", hook.slice(ours.length), this.#deps.sealKey()) : null;
    return address?.org === this.#deps.org() && address.attempt === row.id;
  }

  #link(row: AppRow, by: string): Promise<string> {
    return sealInstallLink("github", { org: this.#deps.org(), bot: botOf(row.holder), attempt: row.id, by, returns: row.returns }, this.#deps.sealKey());
  }

  /** GitHub's Install page; once its webhook said that it is installed, where that page brings no one back, GitHub's sign-in, which does. */
  async #installUrl(row: AppRow, by: string): Promise<string> {
    const state = await this.#link(row, by);
    if (row.seen_installation === null) return `https://github.com/apps/${encodeURIComponent(row.slug!)}/installations/new?state=${encodeURIComponent(state)}`;
    const back = `${this.#deps.origin()}/api/managed-agents/github/apps/installed`;
    return `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: row.client_id!, redirect_uri: back, state })}`;
  }

  /** The live attempt a link is of. */
  #attempt(link: InstallLink): AppRow | undefined {
    return link.org === this.#deps.org() ? rowsOf(this.#deps, "id = ? AND holder = ? AND removed_at IS NULL", link.attempt, holderOf(link.bot))[0] : undefined;
  }

  /** Takes a return from GitHub: written before GitHub is asked, so that the same link does nothing a second time. */
  #take(link: InstallLink, when: string): AppRow | undefined {
    if (!this.#attempt(link)) return undefined;
    return this.#deps.storage().sql.exec<AppRow>(`UPDATE github_apps SET returns = returns + 1 WHERE id = ? AND returns = ? AND ${when} RETURNING *`, link.attempt, link.returns).toArray()[0];
  }

  /** GitHub did not answer: the return is not counted, so the same link brings the person back to where they were. */
  #later(what: string, row: AppRow): { ok: false; reason: ReturnReason } {
    this.#deps.storage().sql.exec("UPDATE github_apps SET returns = returns - 1 WHERE id = ? AND returns = ?", row.id, row.returns);
    this.#log(what, row, { outcome: "github_unavailable" });
    return { ok: false, reason: "unavailable" };
  }

  #log(what: string, row: AppRow, extra: Record<string, unknown>): void {
    console.log(JSON.stringify({ level: "info", event: `bot_github.${what}`, org: this.#deps.org(), bot: botOf(row.holder), attempt: row.id, ...extra }));
  }
}

function leftMessage(row: AppRow, github: BotGitHubLeft["github"]): string {
  if (row.app_url === null) return "If you created the app on GitHub, it is yours to delete there, among your GitHub Apps.";
  if (github === "none") return `We hold no key to ${row.name}, so we did not uninstall it, and never asked anyone to install it. It is yours to delete: ${row.app_url}`;
  if (github === "uninstalled") return `${row.name} is no longer installed. The app itself is yours, to keep or to delete: ${row.app_url}`;
  const here = "It is removed here, and the bot no longer uses it.";
  return github === "pending" ? `${here} GitHub did not answer when we uninstalled it, so we try again. You can also delete it yourself: ${row.app_url}` : `${here} GitHub did not let us uninstall it. Delete it there: ${row.app_url}`;
}

function parsed(body: ArrayBuffer): { action?: unknown; repository_selection?: unknown; installation?: { id?: number; app_id?: unknown; account?: { id?: unknown } } } | null {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
}
