// What a published bot's own Slack app hears (design 031, 6.2): the address named the attempt, that app's secret signs
// the body, and app and team must be those of its install. What is remembered or owed is keyed by the attempt, so two
// apps that hear the same message do not take it from each other, nor from the organization's own app.

import { verifySlackSignature } from "../../channels/slack-events.js";
import { unseal } from "../../crypto/seal.js";
import { owed, RetryAfter } from "../../durable/outbox.js";
import { parseInteraction, parseSlackEnvelope, type ParsedSlackEvent, slackApi, slackRateLimited, slackTokenDead } from "../../slack-api/web-api.js";
import { appSecrets, type BotAppsAt, secretContext } from "./bot-apps.js";
import { POST_SCHEDULE } from "./outbox.js";
import { settings } from "./tables.js";

/** One request Slack sent to an app's address: the untouched body and what signs it. */
export interface BotDelivery {
  route: "events" | "interactions";
  raw: string;
  signature: string;
  timestamp: string;
}

/**
 * - accepted: it was for this app, and what it asks for is owed
 * - ignored: signed, and nothing to do: not for this app's install, or nobody spoke to the bot
 * - unverified: the signature is not this app's
 * - unknown: the attempt is gone, or its app was never made
 */
export interface BotDelivered {
  result: "accepted" | "ignored" | "unverified" | "unknown";
  reason?: string;
  bot?: string;
  /** Slack's, once verified. */
  team?: string;
  kind?: string;
}

interface Installed {
  bot: string;
  state: string;
  app_id: string | null;
  team_id: string | null;
  bot_user: string | null;
  secrets: string | null;
}

/** Who is told what, in which thread. */
interface Notice {
  attempt: string;
  channel: string;
  thread: string;
}

export async function hearBotApp(at: BotAppsAt, attempt: string, d: BotDelivery, seenMs: number): Promise<BotDelivered> {
  const row = at.sql.exec<Installed & Record<string, string | null>>("SELECT bot, state, app_id, team_id, bot_user, secrets FROM bot_apps WHERE attempt = ?", attempt)[0];
  if (!row?.secrets) return { result: "unknown" };
  const { bot } = row;
  const { signing } = await appSecrets(at, { bot, attempt, secrets: row.secrets });
  const signed = new Headers({ "x-slack-signature": d.signature, "x-slack-request-timestamp": d.timestamp });
  if (!(await verifySlackSignature(d.raw, signed, signing))) return { result: "unverified" };

  const said = d.route === "events" ? event(d.raw) : interaction(d.raw);
  if (!said) return { result: "ignored", reason: "invalid_payload", bot };
  const about = { bot, kind: said.kind, ...(said.team ? { team: said.team } : {}) };
  if (row.state !== "active") return { result: "ignored", reason: "not_installed", ...about };
  // The organization may have moved to another workspace since: its bots do not answer in the one it left.
  if (said.app !== row.app_id || said.team !== row.team_id || row.team_id !== settings.get(at.sql, "slackTeamId")) return { result: "ignored", reason: "not_its_install", ...about };

  const { parsed } = said;
  if (parsed?.kind === "revoked") {
    owed.add(at.sql, { group: `bot-gone:${attempt}`, key: `bot-gone:${attempt}`, call: "botAppGone", body: { attempt }, schedule: POST_SCHEDULE });
    return { result: "accepted", ...about };
  }
  if (parsed?.kind !== "message") return { result: "ignored", reason: "nothing_to_do", ...about };
  const { job } = parsed;
  if (!job.mentioned && job.channelType !== "im" && !job.text.includes(`<@${row.bot_user}>`)) return { result: "ignored", reason: "not_spoken_to", ...about };
  const now = Date.now();
  const fresh = at.sql.transaction(() => {
    at.sql.exec("DELETE FROM slack_messages WHERE received_at < ?", now - seenMs);
    // By the message and not the event: Slack sends a mention as two events, and either again when it had no answer.
    const taken = at.sql.exec("INSERT OR IGNORE INTO slack_messages (message_key, received_at) VALUES (?, ?) RETURNING message_key", `${attempt}:${job.channelId}:${job.messageTs}`, now).length > 0;
    if (taken) {
      const body: Notice = { attempt, channel: job.channelId, thread: job.threadTs };
      owed.add(at.sql, { group: `bot:${attempt}:${job.channelId}:${job.threadTs}`, call: "botNotice", body, schedule: POST_SCHEDULE });
    }
    return taken;
  });
  return fresh ? { result: "accepted", ...about } : { result: "ignored", reason: "duplicate", ...about };
}

interface Said {
  kind: string;
  app?: unknown;
  team?: string;
  parsed?: ParsedSlackEvent;
}

function event(raw: string): Said | null {
  let payload: { api_app_id?: unknown; team_id?: unknown } | null;
  try {
    payload = JSON.parse(raw) as typeof payload;
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  const parsed = parseSlackEnvelope(payload);
  return { kind: parsed.kind, app: payload.api_app_id, ...(typeof payload.team_id === "string" ? { team: payload.team_id } : {}), parsed };
}

/** Matched and no more: a bot's app has posted no card yet that could be answered. */
function interaction(raw: string): Said | null {
  const i = parseInteraction(raw) as (ReturnType<typeof parseInteraction> & { api_app_id?: unknown }) | null;
  return i && { kind: i.type ?? "interaction", app: i.api_app_id, ...(i.team?.id ? { team: i.team.id } : {}) };
}

/** The app's token as it stands now, and its sealed form to compare with later; null when it is not in Slack. */
async function tokenOf(at: BotAppsAt, attempt: string): Promise<{ bot: string; sealed: string; token: string } | null> {
  const row = at.sql.exec<{ bot: string; bot_token: string }>("SELECT bot, bot_token FROM bot_apps WHERE attempt = ? AND state = 'active' AND bot_token IS NOT NULL", attempt)[0];
  return row ? { bot: row.bot, sealed: row.bot_token, token: await unseal(row.bot_token, at.sealKey, "bot-slack-app", secretContext(at.org, row.bot, attempt)) } : null;
}

/** Owed: the bot's app says that it cannot answer in Slack yet (6.3). */
export async function tellNotYet(at: BotAppsAt, { attempt, channel, thread }: Notice): Promise<void> {
  const app = await tokenOf(at, attempt);
  if (!app) return;
  const text = `I can't reply in Slack yet. You can talk to me in OpenComputer: ${at.origin}/computer/work/t/${app.bot}`;
  const answer = await slackApi(app.token, "chat.postMessage", { channel, thread_ts: thread, text, unfurl_links: false });
  if (slackRateLimited(answer)) throw new RetryAfter(`chat.postMessage: ${answer.error}`, answer.retryAfterMs ?? 0);
  if (slackTokenDead(answer)) return gone(at, attempt, app);
  if (!answer.ok) console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_notice_failed", bot: app.bot, attempt, error: answer.error ?? "unknown_error" }));
}

/** Owed: Slack said the app was removed. Asked with its token, as the event may be older than another install. */
export async function checkBotApp(at: BotAppsAt, attempt: string): Promise<void> {
  const app = await tokenOf(at, attempt);
  if (!app) return;
  const answer = await slackApi(app.token, "auth.test", {});
  if (slackTokenDead(answer)) return gone(at, attempt, app);
  if (!answer.ok) throw new RetryAfter(`auth.test: ${answer.error}`, answer.retryAfterMs ?? 0);
}

/** Its secrets stay: the app is still in Slack's list, and its owner can allow it again. */
function gone(at: BotAppsAt, attempt: string, app: { bot: string; sealed: string }): void {
  const was = at.sql.exec("UPDATE bot_apps SET state = 'failed', failure = 'removed_from_slack', since = ?, bot_token = NULL WHERE attempt = ? AND bot_token = ? RETURNING bot", Date.now(), attempt, app.sealed);
  if (was.length) console.log(JSON.stringify({ level: "info", event: "slack.bot_app_removed", bot: app.bot, attempt }));
}
