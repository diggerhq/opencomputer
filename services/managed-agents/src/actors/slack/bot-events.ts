// What a published bot's own Slack app hears (design 031, 6.2): the address named the attempt, that app's secret signs
// the body, and app and team must be those of its install. What is remembered or owed is keyed by the attempt, so two
// apps that hear the same message do not take it from each other, nor from the organization's own app.

import { verifySlackSignature } from "../../channels/slack-events.js";
import { unseal } from "../../crypto/seal.js";
import { owed, RetryAfter } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { parseInteraction, parseSlackEnvelope, type ParsedSlackEvent, slackApi, slackRateLimited, slackTokenDead } from "../../slack-api/web-api.js";
import { appSecrets, beingMade, type BotAppsAt, forgetNotices, secretContext } from "./bot-apps.js";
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
 * - challenge: Slack checks that the address is ours; `reason` is `unsigned` when it asks before we can know that it is Slack
 * - accepted: it was for this app, and what it asks for is owed
 * - ignored: signed, and nothing to do: not for this app's install, nobody spoke to the bot, or it takes no messages
 * - unverified: the signature is not this app's
 * - unknown: the attempt is gone, its app was never made, or its secrets do not open. Nothing was verified
 */
export interface BotDelivered {
  result: "challenge" | "accepted" | "ignored" | "unverified" | "unknown";
  reason?: string;
  /** What Slack is to be answered with. */
  challenge?: string;
  bot?: string;
  /** Slack's, once verified. */
  team?: string;
  kind?: string;
}

interface Installed {
  bot: string;
  state: string;
  since: number;
  app_id: string | null;
  team_id: string | null;
  bot_user: string | null;
  secrets: string | null;
}

/** Who is told what, in which thread. */
interface Notice {
  attempt: string;
  /** What `bot_notices` remembers it by. */
  place: string;
  channel: string;
  thread: string;
  /** Not said after this (ms): it is no answer any more. */
  until: number;
}

/** How long a notice Slack does not take, for its rate limit, is tried. Then it is dropped, which is no error. */
const NOTICE_MS = 10 * 60_000;
/** A thread is told once, and one that is still used after this once more. */
const TOLD_MS = 30 * 24 * 60 * 60_000;

/** `live`: whether the bot takes messages now, which is Org's to say. */
export async function hearBotApp(at: BotAppsAt, attempt: string, d: BotDelivery, live: (bot: string) => Promise<boolean>): Promise<BotDelivered> {
  const row = at.sql.exec<Installed & Record<string, string | number | null>>("SELECT bot, state, since, app_id, team_id, bot_user, secrets FROM bot_apps WHERE attempt = ?", attempt)[0];
  if (!row) return { result: "unknown" };
  const said = d.route === "events" ? event(d.raw) : interaction(d.raw);
  const challenge = said?.parsed?.kind === "challenge" ? said.parsed.challenge : null;
  // Slack checks the address while it makes the app, before we have the secret it signs with: only then is that enough.
  if (!row.secrets) return challenge !== null && beingMade(row) ? { result: "challenge", challenge, reason: "unsigned" } : { result: "unknown" };
  const { bot } = row;
  let signing: string;
  try {
    ({ signing } = await appSecrets(at, { bot, attempt, secrets: row.secrets }));
  } catch {
    // They will not open for the next try either, so Slack is not asked for one.
    unreadable(bot, attempt);
    return { result: "unknown" };
  }
  const signed = new Headers({ "x-slack-signature": d.signature, "x-slack-request-timestamp": d.timestamp });
  if (!(await verifySlackSignature(d.raw, signed, signing))) return { result: "unverified" };

  if (challenge !== null) return { result: "challenge", challenge };
  if (!said) return { result: "ignored", reason: "invalid_payload", bot };
  const about = { bot, kind: said.kind, ...(said.team ? { team: said.team } : {}) };
  if (row.state !== "active") return { result: "ignored", reason: "not_installed", ...about };
  // The organization may have moved to another workspace since: its bots do not answer in the one it left.
  if (said.app !== row.app_id || said.team !== row.team_id || row.team_id !== settings.get(at.sql, "slackTeamId")) return { result: "ignored", reason: "not_its_install", ...about };

  const { parsed } = said;
  if (parsed?.kind === "revoked") {
    oweCheck(at.sql, attempt);
    return { result: "accepted", ...about };
  }
  if (parsed?.kind !== "message") return { result: "ignored", reason: "nothing_to_do", ...about };
  const { job } = parsed;
  if (!job.mentioned && job.channelType !== "im" && !job.text.includes(`<@${row.bot_user}>`)) return { result: "ignored", reason: "not_spoken_to", ...about };
  const now = Date.now();
  // Each direct message is a thread of its own to Slack, and one conversation to who writes them.
  const place = job.channelType === "im" ? job.channelId : `${job.channelId}:${job.threadTs}`;
  // Asked before Org is: most of what a bot hears is in a thread that was told.
  if (at.sql.exec("SELECT 1 FROM bot_notices WHERE attempt = ? AND place = ? AND at >= ?", attempt, place, now - TOLD_MS).length) return { result: "ignored", reason: "told_already", ...about };
  // Its app may outlast it: taken out of Slack only once Slack does that.
  if (!(await live(bot))) return { result: "ignored", reason: "bot_closed", ...about };
  const tells = at.sql.transaction(() => {
    at.sql.exec("DELETE FROM bot_notices WHERE at < ?", now - TOLD_MS);
    if (!at.sql.exec("INSERT OR IGNORE INTO bot_notices (attempt, place, at) VALUES (?, ?, ?) RETURNING place", attempt, place, now).length) return false;
    const body: Notice = { attempt, place, channel: job.channelId, thread: job.threadTs, until: now + NOTICE_MS };
    owed.add(at.sql, { group: `bot:${attempt}:${place}`, call: "botNotice", body, schedule: { first: POST_SCHEDULE, every: NOTICE_MS } });
    return true;
  });
  return tells ? { result: "accepted", ...about } : { result: "ignored", reason: "told_already", ...about };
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

/** The app's token as it stands now, and its sealed form to compare with later; null when it is not in Slack, or does not open. */
async function tokenOf(at: BotAppsAt, attempt: string): Promise<{ bot: string; sealed: string; token: string } | null> {
  const row = at.sql.exec<{ bot: string; bot_token: string }>("SELECT bot, bot_token FROM bot_apps WHERE attempt = ? AND bot_token IS NOT NULL", attempt)[0];
  if (!row) return null;
  try {
    return { bot: row.bot, sealed: row.bot_token, token: await unseal(row.bot_token, at.sealKey, "bot-slack-app", secretContext(at.org, row.bot, attempt)) };
  } catch {
    unreadable(row.bot, attempt);
    return null;
  }
}

/** The attempts this isolate logged as unreadable. Anyone who has the address can send to it, so each is logged once. */
const unreadables = new Set<string>();

function unreadable(bot: string, attempt: string): void {
  if (unreadables.has(attempt)) return;
  unreadables.add(attempt);
  console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_unreadable", bot, attempt }));
}

/** Owed: the bot's app says that it cannot answer in Slack yet (6.3). */
export async function tellNotYet(at: BotAppsAt, { attempt, place, channel, thread, until }: Notice): Promise<void> {
  /** Not said, so the thread is not one that was told. */
  const unsaid = () => at.sql.exec("DELETE FROM bot_notices WHERE attempt = ? AND place = ?", attempt, place);
  const app = await tokenOf(at, attempt);
  // It went after the bot was spoken to, and may have gone before the notice was remembered.
  if (!app) return void unsaid();
  const text = `I can't reply in Slack yet. You can talk to me in OpenComputer: ${at.origin}/computer/work/t/${app.bot}`;
  const answer = await slackApi(app.token, "chat.postMessage", { channel, thread_ts: thread, text, unfurl_links: false });
  if (slackRateLimited(answer) && Date.now() < until) throw new RetryAfter(`chat.postMessage: ${answer.error}`, answer.retryAfterMs ?? 0);
  if (answer.ok) return;
  unsaid();
  if (slackTokenDead(answer)) return gone(at, attempt, app);
  console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_notice_dropped", bot: app.bot, attempt, error: answer.error ?? "unknown_error" }));
}

/** The app may be out of Slack: owed the question whether it is. */
export const oweCheck = (sql: Sql, attempt: string): void => owed.add(sql, { group: `bot-gone:${attempt}`, key: `bot-gone:${attempt}`, call: "botAppGone", body: { attempt }, schedule: POST_SCHEDULE });

/** Owed. Asked with its token, as what Slack said may be older than another install. */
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
  if (!was.length) return;
  forgetNotices(at.sql);
  console.log(JSON.stringify({ level: "info", event: "slack.bot_app_removed", bot: app.bot, attempt }));
}
