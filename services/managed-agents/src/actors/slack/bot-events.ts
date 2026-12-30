// What a published bot's own Slack app hears (design 031, 6.2): the address named the attempt, that app's secret signs
// the body, and app and team must be those of its install. What is remembered or owed is keyed by the attempt, so two
// apps that hear the same message do not take it from each other, nor from the organization's own app.
// The bot's owner can read that secret, so a message that arrives here is a hint of a channel and a time (6.5): what
// was said, and by whom, is asked of Slack (bot-heard.ts).

import { verifySlackSignature } from "../../channels/slack-events.js";
import { unseal } from "../../crypto/seal.js";
import { owed, RetryAfter } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { sessionKey } from "../../host-protocol/session-key.js";
import { parseInteraction, parseSlackEnvelope, type ParsedSlackEvent, slackApi, slackRateLimited, slackTokenDead, slackUnanswered } from "../../slack-api/web-api.js";
import { appSecrets, beingMade, type BotAppsAt, forgetPlaces, secretContext } from "./bot-apps.js";
import { POST_SCHEDULE } from "./outbox.js";
import { settings } from "./tables.js";
import { has } from "./whom.js";

/** One request Slack sent to an app's address: the untouched body and what signs it. */
export interface BotDelivery {
  route: "events" | "interactions";
  raw: string;
  signature: string;
  timestamp: string;
}

/**
 * - challenge: Slack checks that the address is ours; `reason` is `unsigned` when it asks before we can know that it is Slack
 * - accepted: it was for this app, and what it asks for is owed; of a message, to ask Slack what it is
 * - ignored: signed, and nothing to do: not for this app's install, nobody spoke to the bot, or it is being asked for already;
 *   `reason` is `too_many_waiting` when Slack is to send it again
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

/** A line of the bot's app that is no answer of the bot's. With neither `to` nor `text`, it was owed before bots replied in Slack, and is dropped. */
export interface Notice {
  attempt: string;
  /** Who is told why the bot does not answer them. They alone see it. */
  to?: { user: string; why: "not_linked" | "not_in_audience" };
  /** What everyone there is told, of a message the bot took (bot-lines.ts). */
  text?: string;
  /** `text` is Slack's own markup, set small, as what is said about the conversation and not in it. */
  small?: true;
  /** The conversation whose line of who reads it this is: known said, it is owed no more (bot-readers.ts). */
  readers?: string;
  /** A page to open, as a button under it. What it leads to is decided there: nothing pressed in Slack is heard (6.5). */
  open?: { label: string; url: string };
  /** What tells it from another, and what `bot_notices` remembers one with `to` by. */
  place: string;
  channel: string;
  /** None at the top level of a channel or a direct message, where they wrote. */
  thread?: string;
  /** Not said after this (ms): it is no answer any more. */
  until: number;
}

/** How long a notice Slack does not take, for its rate limit, is tried. Then it is dropped, which is no error. */
export const NOTICE_MS = 10 * 60_000;
/** One that is as true later, and that nothing else says in Slack, is tried this long. */
export const KEPT_MS = 24 * 60 * 60_000;
/** A thread is told once, and one that is still used after this once more. */
export const TOLD_MS = 30 * 24 * 60 * 60_000;
/** A message is asked of Slack, and taken, until it is this old: after that an answer is none. Longer than Slack repeats an event. */
export const HEARD_MS = 60 * 60_000;
/** Messages of one app that wait for Slack's answer. Who holds its secret can name as many as they like. */
const WAITING_MAX = 50;

/** How far Slack's clock may be ahead of ours. */
const CLOCKS_MS = 60_000;

/** A message Slack is asked about. */
export interface Hint {
  attempt: string;
  channel: string;
  ts: string;
  /** When we were first told of it (ms). */
  told: number;
  /** 👀 was put on it when we were told of it. */
  signed?: true;
}

/** 👀 on a message, or off it. */
export interface Eyes {
  attempt: string;
  channel: string;
  ts: string;
  on: boolean;
}

/** Why a message is not of a time the app answers for: nobody spoke to it before it was in Slack, nor later than now. Null: it is. */
export const outOfTime = (ts: string, installedAt: number): "not_yet" | "too_old" | "before_install" | null => {
  const said = Number(ts) * 1_000;
  const now = Date.now();
  return said > now + CLOCKS_MS ? "not_yet" : said + HEARD_MS < now ? "too_old" : said < installedAt ? "before_install" : null;
};

/** `sign`: puts 👀 on the message, beside the question what it is and not after it. For one that is this bot's or nobody's. */
export async function hearBotApp(at: BotAppsAt, attempt: string, d: BotDelivery, sign: (eyes: Eyes) => void): Promise<BotDelivered> {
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
  // An edit that adds the bot's name is sent as a mention of its own. A message is judged once, when it is first said;
  // what a request leaves out of that, Slack's copy says (bot-heard.ts).
  if (said.edited) return { result: "ignored", reason: "edited", ...about };
  const { job } = parsed;
  // Without its name, a message may still be the bot's: a reply where it was the one last named (whom.ts).
  const named = job.mentioned || job.channelType === "im" || job.text.includes(`<@${row.bot_user}>`);
  const its = named ? "yes" : job.threadTs === job.messageTs ? "no" : has(at.sql, bot, sessionKey(job.teamId, job.channelId, job.threadTs), job.messageTs);
  if (its === "no") return { result: "ignored", reason: "not_spoken_to", ...about };
  const message = { attempt, channel: job.channelId, ts: job.messageTs };
  const not = oweHeard(at.sql, { ...message, told: Date.now(), ...(its === "yes" ? { signed: true as const } : {}) }, row.since);
  if (not) return { result: "ignored", reason: not, ...about };
  if (its === "yes") sign({ ...message, on: true });
  return { result: "accepted", ...about };
}

/** Owes the question what the message is (bot-heard.ts), or says why not. */
function oweHeard(sql: Sql, hint: Hint, installedAt: number): string | null {
  const { attempt, channel, ts } = hint;
  if (!/^[CDG][A-Z0-9]{1,30}$/.test(channel) || !/^\d{10}\.\d{6}$/.test(ts)) return "invalid_payload";
  const not = outOfTime(ts, installedAt);
  if (not) return not;
  const app = `bot-heard:${attempt}:`;
  const key = `${app}${channel}:${ts}`;
  return sql.transaction(() => {
    // Slack sends a mention twice, as two events.
    if (owed.has(sql, key) || sql.exec("SELECT 1 FROM bot_heard WHERE attempt = ? AND channel = ? AND ts = ?", attempt, channel, ts).length) return "heard_already";
    if (sql.exec("SELECT 1 FROM _owed WHERE key >= ? AND key < ? LIMIT ?", app, `${app}~`, WAITING_MAX).length === WAITING_MAX) return "too_many_waiting";
    // In a channel's order. Each is given up by its age, so none holds the others up for longer.
    owed.add(sql, { group: `${app}${channel}`, key, call: "botHeard", body: hint, schedule: { first: [1_000, ...POST_SCHEDULE], every: 5 * 60_000 } });
    return null;
  });
}

interface Said {
  kind: string;
  app?: unknown;
  team?: string;
  parsed?: ParsedSlackEvent;
  edited?: boolean;
}

function event(raw: string): Said | null {
  let payload: { api_app_id?: unknown; team_id?: unknown; event?: { edited?: unknown } | null } | null;
  try {
    payload = JSON.parse(raw) as typeof payload;
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  const parsed = parseSlackEnvelope(payload);
  return { kind: parsed.kind, app: payload.api_app_id, ...(typeof payload.team_id === "string" ? { team: payload.team_id } : {}), parsed, edited: Boolean(payload.event?.edited) };
}

/** Matched and no more: a bot's app posts no card that could be answered. */
function interaction(raw: string): Said | null {
  const i = parseInteraction(raw) as (ReturnType<typeof parseInteraction> & { api_app_id?: unknown }) | null;
  return i && { kind: i.type ?? "interaction", app: i.api_app_id, ...(i.team?.id ? { team: i.team.id } : {}) };
}

/** An app that is in Slack: its token as it stands now, and its sealed form to compare with later. */
export interface InSlack {
  bot: string;
  team: string;
  /** The bot's own user in Slack. */
  user: string;
  sealed: string;
  token: string;
  /** When it was installed, the last time (ms). */
  since: number;
  attempt: string;
}

/** Null when it is not in Slack, or its token does not open. */
export const tokenOf = (at: BotAppsAt, attempt: string): Promise<InSlack | null> => opened(at, "attempt", attempt);

/** The same of the bot's app, whichever attempt it is. */
export const tokenOfBot = (at: BotAppsAt, bot: string): Promise<InSlack | null> => opened(at, "bot", bot);

async function opened(at: BotAppsAt, by: "attempt" | "bot", id: string): Promise<InSlack | null> {
  const row = at.sql.exec<{ bot: string; attempt: string; team_id: string; bot_user: string; bot_token: string; since: number }>(`SELECT bot, attempt, team_id, bot_user, bot_token, since FROM bot_apps WHERE ${by} = ? AND bot_token IS NOT NULL`, id)[0];
  if (!row) return null;
  try {
    return { bot: row.bot, attempt: row.attempt, team: row.team_id, user: row.bot_user, sealed: row.bot_token, since: row.since, token: await unseal(row.bot_token, at.sealKey, "bot-slack-app", secretContext(at.org, row.bot, row.attempt)) };
  } catch {
    unreadable(row.bot, row.attempt);
    if (by === "bot") throw new Error("bot app unavailable"); // A writer retries a failed lookup. Only absence means detached.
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

/** Owes a line, in the caller's transaction. Those of a `group` go one after another. One for everyone there is never a channel's own: where its thread is not known, nothing is said. */
export const oweNotice = (tx: Sql, group: string, notice: Omit<Notice, "until">, { at = Date.now(), lasts = NOTICE_MS } = {}): void => {
  if (notice.text && !notice.thread && !notice.channel.startsWith("D")) return;
  owed.add(tx, { group: `bot:${notice.attempt}:${group}`, call: "botNotice", body: { ...notice, until: at + lasts } satisfies Notice, at, schedule: { first: POST_SCHEDULE, every: NOTICE_MS } });
};

/** What Slack takes in one text of a block. It refuses the whole message for a longer one. */
const BLOCK_TEXT_MAX = 3_000;

/** Slack's markup cut to what a block takes, with no half of an escape, a link or a character at its end. */
const fitting = (text: string): string => (text.length <= BLOCK_TEXT_MAX ? text : `${text.slice(0, BLOCK_TEXT_MAX - 1).replace(/[&<][^;>]*$|[\ud800-\udbff]$/, "")}…`);

/** The blocks of a line that is more than its text. `verbatim`: names people chose are in it, and Slack makes no link or mention of them. */
const drawn = ({ text, small, open }: Notice): { blocks?: object[] } => {
  if (!text || !(small || open)) return {};
  const words = { type: "mrkdwn", text: fitting(text), verbatim: true };
  return { blocks: [small ? { type: "context", elements: [words] } : { type: "section", text: words }, ...(open ? [{ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: open.label }, url: open.url }] }] : [])] };
};

/**
 * Owed: the bot's app says a line, as to one person why it does not answer them (6.3). `byWriter`: has the writer of that place
 * post it, in its order (6.4), and says whether it took it, or that it is in Slack; only a place without a writer may post directly.
 */
export async function tellNotice(at: BotAppsAt, notice: Notice, byWriter: (at: { bot: string; team: string; channel: string; thread: string | null }, post: { method: string; args: Record<string, unknown>; key?: string }) => Promise<"taken" | "said" | "no_writer" | "refused">): Promise<void> {
  const { attempt, place, channel, thread, to, text: open, until } = notice;
  /** Not said, so the place is not one that was told. */
  const unsaid = () => at.sql.exec("DELETE FROM bot_notices WHERE attempt = ? AND place = ?", attempt, place);
  const said = () => void (notice.readers && at.sql.exec("UPDATE bot_place SET readers = '' WHERE session_id = ?", notice.readers));
  const app = await tokenOf(at, attempt);
  // It went after the bot was spoken to; or this is the line that it cannot reply, which is not so any more; or it is no answer by now.
  if (!app || !(to || open) || Date.now() > until) return void unsaid();
  const direct = channel.startsWith("D");
  // A direct message is theirs alone to see as it is.
  const alone = to && !direct;
  const method = alone ? "chat.postEphemeral" : "chat.postMessage";
  const text =
    open ??
    (to!.why === "not_linked"
      ? `I can't answer you yet. I answer people whose Slack is linked to OpenComputer, and yours isn't. Link it here: ${at.origin}/managed-agents/connections`
      : "I can't answer you. My owner chose whom I answer, and you are not on that list.");
  const args = { channel, ...(thread ? { thread_ts: thread } : {}), ...(alone ? { user: to.user } : {}), text, ...drawn(notice), unfurl_links: false };
  // With a key the writer looks for what it posted, and posts it again when it is not there. What one person alone sees never is.
  const key = alone ? {} : { key: notice.readers ? `notice:${place}` : `notice:${place}:${until}` }; // that line is one message, however often it is owed
  const writer = thread || direct ? await byWriter({ bot: app.bot, team: app.team, channel, thread: direct ? null : thread! }, { method, args, ...key }) : "no_writer";
  if (writer === "said") said();
  if (writer !== "no_writer") return;
  const answer = await slackApi(app.token, method, args);
  // A line that is to be read is better said twice than not at all.
  const again = notice.small || notice.open ? slackUnanswered(answer) : slackRateLimited(answer);
  if (again && Date.now() < until) throw new RetryAfter(`${method}: ${answer.error}`, answer.retryAfterMs ?? 0);
  if (answer.ok) return said();
  unsaid();
  if (slackTokenDead(answer)) return gone(at, attempt, app);
  console.warn(JSON.stringify({ level: "warn", event: "slack.bot_app_notice_dropped", bot: app.bot, attempt, error: answer.error ?? "unknown_error" }));
}

/** 👀 on a message or off it, owed in the caller's transaction, in the order of that message's. */
export const oweEyes = (tx: Sql, eyes: Eyes): void => owed.add(tx, { group: `bot-eyes:${eyesOf(eyes)}`, call: "botEyes", body: eyes, schedule: POST_SCHEDULE });

/** What tells one message's from another's. */
export const eyesOf = ({ attempt, channel, ts }: Eyes): string => `${attempt}:${channel}:${ts}`;

/** Asked again while Slack does not answer. A refusal is final: it is there, or gone, or the message is. */
export async function putEyes(at: BotAppsAt, { attempt, channel, ts, on }: Eyes): Promise<void> {
  const app = await tokenOf(at, attempt);
  if (!app) return;
  const method = on ? "reactions.add" : "reactions.remove";
  const answer = await slackApi(app.token, method, { channel, timestamp: ts, name: "eyes" });
  if (slackUnanswered(answer)) throw new RetryAfter(`${method}: ${answer.error}`, answer.retryAfterMs ?? 0);
  if (slackTokenDead(answer)) gone(at, attempt, app);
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
export function gone(at: BotAppsAt, attempt: string, app: { bot: string; sealed: string }): void {
  const was = at.sql.exec("UPDATE bot_apps SET state = 'failed', failure = 'removed_from_slack', since = ?, bot_token = NULL WHERE attempt = ? AND bot_token = ? RETURNING bot", Date.now(), attempt, app.sealed);
  if (!was.length) return;
  forgetPlaces(at.sql);
  console.log(JSON.stringify({ level: "info", event: "slack.bot_app_removed", bot: app.bot, attempt }));
}
