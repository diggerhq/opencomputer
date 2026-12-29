// The install of a published bot's own Slack app (design 031, 6.1): what Slack's Allow page comes back with. It is
// taken only for the organization's own workspace, once for each link, from the owner who was given it (webhooks.ts). The bot's token stays here, sealed: it reaches no machine (guarantee 9).

import type { BotSlackFailure } from "../../api-objects/bot-slack.js";
import { exchangeSlackOAuthCode, SlackApiError, uninstallSlackApp } from "../../channels/slack-api.js";
import { validateSlackOAuthGrant } from "../../channels/slack-setup.js";
import { seal } from "../../crypto/seal.js";
import { appSecrets, type BotAppsAt, OPEN, redirectOf, secretContext } from "./bot-apps.js";
import { oweCheck } from "./bot-events.js";
import { BOT_SCOPES } from "./bot-manifest.js";
import { settings } from "./tables.js";

/** What the redirect carried. */
export type InstallReturn = { code: string } | { error: string };
/** `spent`: the link had its return, or its attempt waits for none any more. Otherwise the bot's page says why not. */
export type InstallOutcome = { ok: true } | { ok: false; spent?: true };

interface Attempt {
  bot: string;
  attempt: string;
  app_id: string | null;
  client_id: string | null;
  secrets: string | null;
}

/** Takes the install once for each link, or keeps why not for the bot's page. An app that is in Slack already is left as it is, whatever comes back. */
export async function installBotApp(at: BotAppsAt, attempt: string, returns: number, back: InstallReturn): Promise<InstallOutcome> {
  const row = at.sql.exec<Attempt & Record<string, string | null>>(`UPDATE bot_apps SET returns = returns + 1 WHERE attempt = ? AND returns = ? AND ${OPEN} RETURNING bot, attempt, app_id, client_id, secrets`, attempt, returns)[0];
  if (!row?.app_id || !row.client_id || !row.secrets) return { ok: false, spent: true };
  const { bot } = row;
  const not = (code: BotSlackFailure["code"], state: "awaiting_consent" | "failed" = "awaiting_consent"): InstallOutcome => {
    at.sql.exec(`UPDATE bot_apps SET state = ?, failure = ?, since = ? WHERE attempt = ? AND ${OPEN}`, state, code, Date.now(), attempt);
    console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_not_installed", bot, attempt, reason: code }));
    return { ok: false };
  };
  if ("error" in back) {
    if (back.error === "access_denied") return not("not_allowed");
    if (back.error === "invalid_team_for_non_distributed_app") return not("other_workspace", "failed");
    // Slack documents no answer for "an admin was asked"; should one come, its code names the approval.
    if (!/approv/i.test(back.error)) return not("not_completed");
    at.sql.exec(`UPDATE bot_apps SET state = 'awaiting_approval', failure = NULL, since = ? WHERE attempt = ? AND ${OPEN}`, Date.now(), attempt);
    return { ok: false };
  }
  let app;
  let grant;
  try {
    app = { clientId: row.client_id, clientSecret: (await appSecrets(at, { bot, attempt, secrets: row.secrets })).client };
    grant = await exchangeSlackOAuthCode({ ...app, code: back.code, redirectUri: redirectOf(at) });
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_exchange_failed", bot, attempt, error: error instanceof SlackApiError ? error.code : app ? "transport" : "unreadable" }));
    return not("not_completed");
  }
  const installed = () => at.sql.exec("SELECT 1 FROM bot_apps WHERE attempt = ? AND state = 'active'", attempt).length > 0;
  /** Not ours to keep: taken out of Slack, as far as Slack lets us. Not when another link of this app did its work meanwhile: that one would go too. */
  const undo = async () => {
    if (!installed()) await uninstallSlackApp(grant.accessToken, app).catch(() => {});
  };
  if (grant.isEnterpriseInstall) {
    await undo();
    return not("whole_enterprise");
  }
  if (grant.teamId !== settings.get(at.sql, "slackTeamId")) {
    await undo();
    // Slack puts such an app only in the workspace it was made in, so this one can never come to the organization's.
    return not("other_workspace", "failed");
  }
  const valid = validateSlackOAuthGrant(grant, { appId: row.app_id, requiredScopes: BOT_SCOPES });
  if (!valid.ok) {
    await undo();
    return not(valid.failure.result === "scope_missing" ? "permissions_missing" : "not_completed");
  }
  const token = await seal(valid.grant.accessToken, at.sealKey, "bot-slack-app", secretContext(at.org, bot, attempt));
  const kept = at.sql.exec<{ returns: number }>(
    `UPDATE bot_apps SET state = 'active', failure = NULL, since = ?, team_id = ?, team_name = ?, bot_user = ?, bot_token = ?, installed_by = ? WHERE attempt = ? AND ${OPEN} RETURNING returns`,
    Date.now(),
    valid.grant.teamId,
    valid.grant.teamName ?? null,
    valid.grant.botUserId,
    token,
    grant.authedUserId ?? null,
    attempt,
  );
  if (!kept.length) {
    if (installed()) return { ok: true };
    // While Slack was asked its owner took it out, or the organization's Slack changed.
    await undo();
    return { ok: false, spent: true };
  }
  // Not the attempt's first return: that of another link may have taken the app out while this one was under way, and Slack said so before this token was here to doubt.
  if (kept[0]!.returns > 1) oweCheck(at.sql, attempt);
  console.log(JSON.stringify({ level: "info", event: "slack.bot_app_installed", bot, attempt, teamId: valid.grant.teamId }));
  return { ok: true };
}
