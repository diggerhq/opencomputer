// A published bot's own Slack app (design 031, 6.1): made with a configuration token its owner pastes, which is used
// here once and kept nowhere, not as a hash either. The attempt is stored before Slack is asked, so an answer that is
// lost leaves `unknown`, and no second app is made while the first may be there.

import type { BotSlack, BotSlackFailure, BotSlackState } from "../../api-objects/bot-slack.js";
import { createSlackAppFromManifest, SlackApiError, uninstallSlackApp } from "../../channels/slack-api.js";
import { slackAuthorizationUrl, slackCreationFailure } from "../../channels/slack-setup.js";
import { seal, unseal } from "../../crypto/seal.js";
import type { Reply, Refusal } from "../../durable/rpc-reply.js";
import type { Sql } from "../../durable/sql.js";
import { mintId } from "../../ids/session-ids.js";
import { sealAddress } from "../../slack-api/bot-address.js";
import { BOT_SCOPES, botManifest, slackAppName } from "./bot-manifest.js";
import { settings } from "./tables.js";
import { slackTokenDead } from "../../slack-api/web-api.js";

/** Longer than Slack's answer can take: an attempt still `creating` after it lost its answer, as when this object was reset. */
const CREATING_MS = 120_000;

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
  const row = sql.exec<Row & Record<string, string | number | null>>("SELECT bot, attempt, name, state, since, failure, retry_key, app_id, client_id, team_id, team_name FROM bot_apps WHERE bot = ?", bot)[0];
  if (!row) return null;
  return row.state === "creating" && row.since + CREATING_MS < Date.now() ? { ...row, state: "unknown", since: row.since + CREATING_MS } : row;
}

export const redirectOf = (at: BotAppsAt) => `${at.origin}/api/managed-agents/computer/slack/apps/callback`;

/** `link`: whether who asks may put it in Slack, and so is given the link to allow it. */
export async function botApp(at: BotAppsAt, bot: string, link: boolean): Promise<BotSlack> {
  const row = rowOf(at.sql, bot);
  if (!row) return { state: "none" };
  const teamId = row.team_id ?? settings.get(at.sql, "slackTeamId");
  const teamName = row.team_name ?? settings.get(at.sql, "slackTeamName") ?? teamId;
  const click = row.client_id && (row.state === "awaiting_consent" || row.state === "awaiting_approval" || row.failure === "removed_from_slack");
  return {
    attempt: row.attempt,
    state: row.state,
    since: new Date(row.since).toISOString(),
    ...(link && click
      ? {
          installUrl: slackAuthorizationUrl({
            clientId: row.client_id!,
            scopes: BOT_SCOPES,
            // Good until the app is installed, as an admin may take days. It is no secret: only a code of this very app is taken with it.
            state: await sealAddress({ org: at.org, attempt: row.attempt }, at.sealKey),
            redirectUri: redirectOf(at),
            ...(teamId ? { teamId } : {}),
          }),
        }
      : {}),
    ...(row.failure ? { failure: { code: row.failure, message: words(row.failure, row.name, teamName ?? "your Slack") } } : {}),
    ...(teamId ? { team: { id: teamId, name: teamName! } } : {}),
    ...(row.app_id ? { app: { id: row.app_id, name: row.name, ...(row.state === "active" && teamId ? { url: `https://slack.com/app_redirect?app=${row.app_id}&team=${teamId}` } : {}) } } : {}),
  };
}

/** Makes the app, unless an attempt is there that is not `failed`: then says how that one stands. */
export async function startBotApp(at: BotAppsAt, ask: StartBotApp): Promise<Reply<{ slack: BotSlack; made: boolean }>> {
  const there = rowOf(at.sql, ask.bot);
  if (there && (there.state !== "failed" || (ask.retryKey !== undefined && there.retry_key === ask.retryKey))) return { ok: true, slack: await botApp(at, ask.bot, true), made: false };
  if (!settings.get(at.sql, "slackTeamId")) return refused("slack_not_connected", "Connect your organization's Slack first. A bot is added to the same workspace.");
  const attempt = mintId("bsa");
  const name = slackAppName(ask.name);
  const address = `${at.origin}/api/managed-agents/computer/slack/apps/${await sealAddress({ org: at.org, attempt }, at.sealKey)}`;
  // Sealing let other calls in, and one of them may have started an attempt.
  const now = rowOf(at.sql, ask.bot);
  if (now?.attempt !== there?.attempt) return { ok: true, slack: await botApp(at, ask.bot, true), made: false };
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
  try {
    const app = await createSlackAppFromManifest(ask.configurationToken, botManifest(name, { events: `${address}/events`, interactivity: `${address}/interactivity`, redirect: redirectOf(at) }));
    const secrets = await seal(JSON.stringify({ client: app.clientSecret, signing: app.signingSecret }), at.sealKey, "bot-slack-app", secretContext(at.org, ask.bot, attempt));
    at.sql.exec("UPDATE bot_apps SET state = 'awaiting_consent', since = ?, app_id = ?, client_id = ?, secrets = ? WHERE attempt = ?", Date.now(), app.appId, app.clientId, secrets, attempt);
  } catch (error) {
    const code = error instanceof SlackApiError ? rejection(error) : null;
    if (code) became("failed", code);
    else became("unknown", null);
    // Slack's own code, and where in our manifest it points: the token is in no log.
    console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_not_made", bot: ask.bot, attempt, outcome: code ? "failed" : "unknown", error: error instanceof SlackApiError ? error.code : "internal", ...(error instanceof SlackApiError && error.manifestErrors?.[0]?.pointer ? { at: error.manifestErrors[0].pointer.slice(0, 120) } : {}) }));
  }
  return { ok: true, slack: await botApp(at, ask.bot, true), made: true };
}

/** Takes the bot's app out of Slack and forgets it, or an attempt whose answer was lost. The app itself stays in Slack's list of apps. */
export async function dropBotApp(at: BotAppsAt, bot: string): Promise<Reply<object>> {
  if (rowOf(at.sql, bot)?.state === "creating") return refused("creating", "Slack is still making the app. Try again in a moment.", { retryAfterMs: 5_000 });
  const row = at.sql.exec<{ attempt: string; client_id: string; secrets: string; bot_token: string }>("SELECT attempt, client_id, secrets, bot_token FROM bot_apps WHERE bot = ? AND bot_token IS NOT NULL", bot)[0];
  if (row) {
    const { client } = await appSecrets(at, { bot, ...row });
    const token = await unseal(row.bot_token, at.sealKey, "bot-slack-app", secretContext(at.org, bot, row.attempt));
    try {
      await uninstallSlackApp(token, { clientId: row.client_id, clientSecret: client });
    } catch (error) {
      const code = error instanceof SlackApiError ? error.code : "transport";
      // Its token is all we can take it out with, so it is kept until Slack has answered. A dead one is out already.
      if (!slackTokenDead({ ok: false, error: code })) {
        console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_not_removed", bot, attempt: row.attempt, error: code }));
        return refused("slack_unavailable", "Slack did not take the app out. Try again in a minute.", { retryAfterMs: 60_000 });
      }
    }
    at.sql.exec("DELETE FROM bot_apps WHERE attempt = ? AND bot_token = ?", row.attempt, row.bot_token);
    // Installed again meanwhile, with another token.
    return rowOf(at.sql, bot) ? refused("slack_unavailable", "The app was added to Slack again just now. Try again.", { retryAfterMs: 1_000 }) : { ok: true };
  }
  at.sql.exec("DELETE FROM bot_apps WHERE bot = ?", bot);
  return { ok: true };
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

function words(code: FailureCode, name: string, team: string): string {
  switch (code) {
    case "app_limit_reached":
      return `${team}'s Slack already has ten apps, the most a free Slack allows. Remove one there, or upgrade Slack.`;
    case "token_expired":
      return "That token has expired. Slack's last twelve hours: make a new one there and paste it.";
    case "token_not_accepted":
      return `Slack did not accept that token. Make a new one for ${team}'s Slack and paste it.`;
    case "rate_limited":
      return "Slack is asking us to slow down. Try again in a minute.";
    case "name_not_accepted":
      return `Slack did not accept "${name}" as an app's name. Rename the bot and try again.`;
    case "address_not_accepted":
      return "Slack could not use the address where OpenComputer listens for it. Your token is fine, and so is the bot. Try again in a minute; if it stays, tell whoever runs OpenComputer for you.";
    case "app_not_accepted":
      return "Slack did not accept the app as we described it. That is ours to fix: your token is fine, and so is the bot.";
    case "not_allowed":
      return `Nobody clicked Allow for ${name}. Open Slack's page again, or ask an admin of ${team}'s Slack to.`;
    case "not_completed":
      return "Slack did not finish adding the app. Click Allow again.";
    case "permissions_missing":
      return `${name} was not given everything it asked for in Slack. Click Allow again and leave all of it on.`;
    case "whole_enterprise":
      return `${name} can be added to one workspace, not to a whole Slack organization. Click Allow again and choose ${team}.`;
    case "other_workspace":
      return `That token was from another Slack workspace. Make one in ${team}'s Slack and paste it.`;
    case "removed_from_slack":
      return `Someone removed ${name} from ${team}'s Slack. Its Slack chats stay readable here.`;
  }
}
