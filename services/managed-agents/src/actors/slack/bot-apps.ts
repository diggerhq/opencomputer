// A published bot's own Slack app (design 031, 6.1): made with a configuration token its owner pastes, which is used
// here once and kept nowhere, not as a hash either. The attempt is stored before Slack is asked, so an answer that is
// lost leaves `unknown`, and no second app is made while the first may be there.

import type { BotCard } from "../../api-objects/bot.js";
import type { BotSlack, BotSlackFailure, BotSlackState } from "../../api-objects/bot-slack.js";
import { createSlackAppFromManifest, SlackApiError, slackTokenTeam, uninstallSlackApp } from "../../channels/slack-api.js";
import { slackAuthorizationUrl, slackCreationFailure } from "../../channels/slack-setup.js";
import { seal, unseal } from "../../crypto/seal.js";
import type { Reply, Refusal } from "../../durable/rpc-reply.js";
import type { Sql } from "../../durable/sql.js";
import { mintId } from "../../ids/session-ids.js";
import { sealAddress, sealInstallLink } from "../../slack-api/bot-address.js";
import { BOT_SCOPES, botManifest, slackAppName } from "./bot-manifest.js";
import { settings } from "./tables.js";
import { slackRateLimited, slackTokenDead } from "../../slack-api/web-api.js";

/** Longer than Slack's answer can take: an attempt still `creating` after it lost its answer, as when this object was reset. */
const CREATING_MS = 120_000;

/** Slack is making the attempt's app now, as far as we know. */
export const beingMade = (row: { state: string; since: number }): boolean => row.state === "creating" && row.since + CREATING_MS > Date.now();

/** An app whose owner may still click Allow for it. */
export const OPEN = "(state IN ('awaiting_consent', 'awaiting_approval') OR failure = 'removed_from_slack')";

/** Kept as Slack's codes for the app; its words are made when read, so a stored one never goes stale. */
type FailureCode = BotSlackFailure["code"];

interface Row {
  bot: string;
  attempt: string;
  name: string;
  state: Exclude<BotSlackState, "none">;
  since: number;
  failure: FailureCode | null;
  retry_key: string | null;
  app_id: string | null;
  client_id: string | null;
  team_id: string | null;
  team_name: string | null;
  returns: number;
}

export interface BotAppsAt {
  sql: Sql;
  org: string;
  /** The app's public origin, no slash at its end. */
  origin: string;
  sealKey: string | undefined;
}

export interface StartBotApp {
  bot: string;
  name: string;
  /** Used for one call, never stored or logged. */
  configurationToken: string;
  /** The member who asks. */
  by: string;
  retryKey?: string;
}

const refused = (reason: string, message: string, more: Record<string, unknown> = {}): Refusal => ({ ok: false, code: "refused", status: 409, message, reason, ...more });

function rowOf(sql: Sql, bot: string): Row | null {
  const row = sql.exec<Row & Record<string, string | number | null>>("SELECT bot, attempt, name, state, since, failure, retry_key, app_id, client_id, team_id, team_name, returns FROM bot_apps WHERE bot = ?", bot)[0];
  if (!row) return null;
  return row.state === "creating" && !beingMade(row) ? { ...row, state: "unknown", since: row.since + CREATING_MS } : row;
}

export const redirectOf = (at: BotAppsAt) => `${at.origin}/api/managed-agents/computer/slack/apps/callback`;

/** The workspace an app is in, or would be added to. */
function teamOf(sql: Sql, row: Row | null): { id: string; name: string } | null {
  const id = row?.team_id ?? settings.get(sql, "slackTeamId");
  return id ? { id, name: row?.team_name ?? settings.get(sql, "slackTeamName") ?? id } : null;
}

/** Where a person opens the app in Slack; null while it is not there. */
const addressOf = (row: Row, team: { id: string } | null): string | null =>
  row.state === "active" && row.app_id && team ? `https://slack.com/app_redirect?app=${row.app_id}&team=${team.id}` : null;

/** Of `bots` those that are in Slack, by id: for their cards. */
export function botsInSlack({ sql }: BotAppsAt, bots: string[]): Record<string, NonNullable<BotCard["slack"]>> {
  return Object.fromEntries(
    bots.flatMap((bot) => {
      const row = rowOf(sql, bot);
      const team = teamOf(sql, row);
      const url = row && addressOf(row, team);
      return url ? [[bot, { team: team!, url }]] : [];
    }),
  );
}

/** `linkFor`: the member who asks, when they may put it in Slack: they are given a link to allow it, which is theirs alone. */
export async function botApp(at: BotAppsAt, bot: string, linkFor: string | null): Promise<BotSlack> {
  const row = rowOf(at.sql, bot);
  const team = teamOf(at.sql, row);
  if (!row) return { state: "none", ...(team ? { team } : {}) };
  const url = addressOf(row, team);
  const click = row.client_id && (row.state === "awaiting_consent" || row.state === "awaiting_approval" || row.failure === "removed_from_slack");
  return {
    attempt: row.attempt,
    state: row.state,
    since: new Date(row.since).toISOString(),
    ...(linkFor !== null && click
      ? {
          installUrl: slackAuthorizationUrl({
            clientId: row.client_id!,
            scopes: BOT_SCOPES,
            state: await sealInstallLink("slack", { org: at.org, bot, attempt: row.attempt, by: linkFor, returns: row.returns }, at.sealKey),
            redirectUri: redirectOf(at),
            ...(team ? { teamId: team.id } : {}),
          }),
        }
      : {}),
    ...(row.failure ? { failure: { code: row.failure, message: words(row.failure, row.name, team?.name, row.app_id !== null) } } : {}),
    ...(team ? { team } : {}),
    ...(row.app_id ? { app: { id: row.app_id, name: row.name, ...(url ? { url } : {}) } } : {}),
  };
}

/** Makes the app, unless an attempt is there that is not `failed`: then says how that one stands. */
export async function startBotApp(at: BotAppsAt, ask: StartBotApp): Promise<Reply<{ slack: BotSlack; made: boolean }>> {
  const there = rowOf(at.sql, ask.bot);
  if (there && (there.state !== "failed" || (ask.retryKey !== undefined && there.retry_key === ask.retryKey))) return { ok: true, slack: await botApp(at, ask.bot, ask.by), made: false };
  const teamId = settings.get(at.sql, "slackTeamId");
  if (!teamId) return refused("slack_not_connected", "Connect your organization's Slack first. A bot is added to the same workspace.");
  const attempt = mintId("bsa");
  const name = slackAppName(ask.name);
  const address = `${at.origin}/api/managed-agents/computer/slack/apps/${await sealAddress("slack", { org: at.org, attempt }, at.sealKey)}`;
  // Sealing let other calls in, and one of them may have started an attempt.
  const now = rowOf(at.sql, ask.bot);
  if (now?.attempt !== there?.attempt) return { ok: true, slack: await botApp(at, ask.bot, ask.by), made: false };
  at.sql.exec(
    "INSERT OR REPLACE INTO bot_apps (bot, attempt, name, state, since, started_by, retry_key) VALUES (?, ?, ?, 'creating', ?, ?, ?)",
    ask.bot,
    attempt,
    name,
    Date.now(),
    ask.by,
    ask.retryKey ?? null,
  );
  const became = (state: Row["state"], failure: FailureCode | null) => at.sql.exec("UPDATE bot_apps SET state = ?, failure = ?, since = ? WHERE attempt = ?", state, failure, Date.now(), attempt);
  // An app is made in its token's workspace and can be added to no other. Slack does not document that it names the
  // workspace of such a token, so one it does not name goes on, and the install is what refuses another (bot-install.ts).
  const tokens = await slackTokenTeam(ask.configurationToken);
  if (tokens && tokens !== teamId) {
    became("failed", "other_workspace");
    console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_not_made", bot: ask.bot, attempt, outcome: "failed", error: "other_workspace" }));
    return { ok: true, slack: await botApp(at, ask.bot, ask.by), made: true };
  }
  try {
    const app = await createSlackAppFromManifest(ask.configurationToken, botManifest(name, { events: `${address}/events`, interactivity: `${address}/interactivity`, redirect: redirectOf(at) }));
    const secrets = await seal(JSON.stringify({ client: app.clientSecret, signing: app.signingSecret }), at.sealKey, "bot-slack-app", secretContext(at.org, ask.bot, attempt));
    // The organization's Slack may have changed while Slack was asked: this app can be added to the one before only.
    const moved = settings.get(at.sql, "slackTeamId") !== teamId;
    at.sql.exec("UPDATE bot_apps SET state = ?, failure = ?, since = ?, app_id = ?, client_id = ?, secrets = ? WHERE attempt = ?", moved ? "failed" : "awaiting_consent", moved ? "workspace_changed" : null, Date.now(), app.appId, app.clientId, secrets, attempt);
  } catch (error) {
    const code = error instanceof SlackApiError ? rejection(error) : null;
    if (code) became("failed", code);
    else became("unknown", null);
    // Slack's own code, and where in our manifest it points: the token is in no log.
    console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_not_made", bot: ask.bot, attempt, outcome: code ? "failed" : "unknown", error: error instanceof SlackApiError ? error.code : "internal", ...(error instanceof SlackApiError && error.manifestErrors?.[0]?.pointer ? { at: error.manifestErrors[0].pointer.slice(0, 120) } : {}) }));
  }
  return { ok: true, slack: await botApp(at, ask.bot, ask.by), made: true };
}

/** An app that we no longer hold and Slack still does: its owner's to delete. */
export interface LeftInSlack {
  id: string;
  name: string;
}

/**
 * Takes the bot's app out of Slack and forgets it, or an attempt whose answer was lost. The app itself stays in Slack's
 * list of apps. While Slack may yet take it out it is kept, as its token is all we can do that with; when Slack will
 * not, it is forgotten all the same, and `left` says what is still there.
 */
export async function dropBotApp(at: BotAppsAt, bot: string): Promise<Reply<{ left?: LeftInSlack }>> {
  const there = rowOf(at.sql, bot);
  if (there?.state === "creating") return refused("creating", "Slack is still making the app. Try again in a moment.", { retryAfterMs: 5_000 });
  const row = at.sql.exec<Kept & Record<string, string>>(`SELECT ${KEPT} FROM bot_apps WHERE bot = ? AND bot_token IS NOT NULL`, bot)[0];
  if (row) {
    const out = await takeOut(at, row);
    if (out === "later") return refused("slack_unavailable", "Slack did not take the app out. Try again in a minute.", { retryAfterMs: 60_000 });
    at.sql.exec("DELETE FROM bot_apps WHERE attempt = ? AND bot_token = ?", row.attempt, row.bot_token);
    forgetPlaces(at.sql);
    // Installed again meanwhile, with another token.
    if (rowOf(at.sql, bot)) return refused("slack_unavailable", "The app was added to Slack again just now. Try again.", { retryAfterMs: 1_000 });
    return { ok: true, ...(out === "never" ? { left: { id: row.app_id, name: row.name } } : {}) };
  }
  at.sql.exec("DELETE FROM bot_apps WHERE bot = ?", bot);
  return { ok: true };
}

/** What it takes to take an installed app out of Slack. */
interface Kept {
  bot: string;
  attempt: string;
  name: string;
  app_id: string;
  client_id: string;
  secrets: string;
  bot_token: string;
}
const KEPT = "bot, attempt, name, app_id, client_id, secrets, bot_token";

/** `out`: not in the workspace any more. `later`: Slack may do it when asked again. `never`: it will not, with what we hold. */
async function takeOut(at: BotAppsAt, row: Kept): Promise<"out" | "later" | "never"> {
  let code = "unreadable";
  let outcome: "later" | "never" = "never";
  try {
    const { client } = await appSecrets(at, row);
    const token = await unseal(row.bot_token, at.sealKey, "bot-slack-app", secretContext(at.org, row.bot, row.attempt));
    try {
      await uninstallSlackApp(token, { clientId: row.client_id, clientSecret: client });
      return "out";
    } catch (error) {
      code = error instanceof SlackApiError ? error.code : "transport";
      const answer = { ok: false, error: code };
      if (slackTokenDead(answer)) return "out";
      if (!(error instanceof SlackApiError) || error.outcome === "uncertain" || slackRateLimited(answer)) outcome = "later";
    }
  } catch {
    // Its secrets do not open: nothing can be asked of Slack for it, now or later.
  }
  console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_not_removed", bot: row.bot, attempt: row.attempt, error: code, outcome }));
  return outcome;
}

/**
 * The organization's Slack is unlinked or is another workspace now: no bot's app is its any more. Their tokens are
 * dropped here at once, in the caller's transaction; what it answers then takes the apps out of Slack, as far as Slack does.
 */
export function leaveWorkspace(sql: Sql): (at: BotAppsAt) => Promise<unknown> {
  const rows = sql.exec<Kept & Record<string, string>>(`SELECT ${KEPT} FROM bot_apps WHERE bot_token IS NOT NULL`);
  sql.exec(`UPDATE bot_apps SET state = 'failed', failure = 'workspace_changed', since = ?, bot_token = NULL, bot_user = NULL, team_id = NULL, team_name = NULL WHERE state = 'active' OR ${OPEN}`, Date.now());
  forgetPlaces(sql);
  return (at) => Promise.all(rows.map((row) => takeOut(at, row)));
}

/** What an app said in a place, and how far it read there, is kept while it is in Slack: added again, it begins anew. */
export function forgetPlaces(sql: Sql): void {
  const out = "attempt NOT IN (SELECT attempt FROM bot_apps WHERE bot_token IS NOT NULL)";
  sql.transaction(() => {
    sql.exec(`DELETE FROM marks WHERE thread_key IN (SELECT session_id FROM bot_place WHERE ${out})`);
    sql.exec(`DELETE FROM bot_place WHERE ${out}`);
    sql.exec(`DELETE FROM bot_notices WHERE ${out}`);
  });
}

export const appSecrets = async (at: BotAppsAt, a: { bot: string; attempt: string; secrets: string }): Promise<{ client: string; signing: string }> =>
  JSON.parse(await unseal(a.secrets, at.sealKey, "bot-slack-app", secretContext(at.org, a.bot, a.attempt))) as { client: string; signing: string };

/** What a sealed value of an attempt is bound to: it opens for no other bot and no other attempt. */
export const secretContext = (org: string, bot: string, attempt: string) => `${org}\0${bot}\0${attempt}`;

/** Slack said no before it made anything; null when it may have made the app. */
function rejection(error: SlackApiError): FailureCode | null {
  const failure = slackCreationFailure(error);
  if (failure.outcome === "uncertain") return null;
  switch (failure.error.code) {
    case "slack_app_limit_reached":
      return "app_limit_reached";
    case "slack_configuration_token_expired":
      return "token_expired";
    case "slack_rate_limited":
      return "rate_limited";
    case "slack_manifest_rejected":
      return faultOf(error.manifestErrors?.[0]?.pointer ?? "");
    default:
      return "token_not_accepted";
  }
}

/** What of the app Slack refused, by where in the manifest it points. */
function faultOf(pointer: string): FailureCode {
  if (/\/(display_)?name$/.test(pointer)) return "name_not_accepted";
  return /url/.test(pointer) ? "address_not_accepted" : "app_not_accepted";
}

/** `made`: the app is there, in whichever workspace. */
function words(code: FailureCode, name: string, workspace: string | undefined, made: boolean): string {
  const team = workspace ?? "your organization";
  switch (code) {
    case "app_limit_reached":
      return `${team}'s Slack already has ten apps, the most a free Slack allows. Remove one there, or upgrade Slack.`;
    case "token_expired":
      return "That token has expired. Slack's tokens last twelve hours: make a new one and paste it.";
    case "token_not_accepted":
      return `Slack did not accept that token. Make a new one for ${team}'s Slack and paste it.`;
    case "rate_limited":
      return "Slack is asking us to slow down. Try again in a minute.";
    case "name_not_accepted":
      return `Slack did not accept "${name}" as an app's name. Rename the bot and try again.`;
    case "address_not_accepted":
      return "Slack could not use the address where OpenComputer listens for this app: it has to be public, on https, and answer Slack. Whoever runs OpenComputer for you can set that right. Your token is fine, and so is the bot.";
    case "app_not_accepted":
      return "Slack did not accept the app as we described it. That is ours to fix: your token is fine, and so is the bot.";
    case "not_allowed":
      return `Nobody clicked Allow for ${name}. Open Slack's page again. If it says an admin has to approve the app, ask an admin of ${team}'s Slack, then click Allow.`;
    case "not_completed":
      return `Slack did not finish adding the app. Click Allow again. If Slack says it cannot be added to ${team}, its token was from another workspace: remove it here and start again with a token from ${team}'s Slack.`;
    case "permissions_missing":
      return `${name} was not given everything it asked for in Slack. Click Allow again and leave all of it on.`;
    case "whole_enterprise":
      return `${name} can be added to one workspace, not to a whole Slack organization. Click Allow again and choose ${team}.`;
    case "other_workspace":
      return made
        ? `That token was from another Slack workspace, so the app ${name} was made there, and it cannot be added to ${team}'s Slack. It is yours to delete, at api.slack.com/apps. Then make a token in ${team}'s Slack and paste it.`
        : `That token is from another Slack workspace, so no app was made. Make a token in ${team}'s Slack and paste it.`;
    case "workspace_changed":
      return `Your organization is no longer connected to the Slack workspace ${name} was for, so the app does not work any more. ${workspace ? `Make a token in ${team}'s Slack and paste it` : "Connect your organization's Slack first, then make a token there and paste it"}. The old app is yours to delete, at api.slack.com/apps.`;
    case "removed_from_slack":
      return `Someone removed ${name} from ${team}'s Slack. Its Slack chats stay readable here.`;
  }
}
