// A published bot's ask, told to its owner in the bot's own direct message with them (design 031, 5 and 6.5). It is a
// link and no more: the owner answers in OpenComputer, signed in. Whoever holds the app's secrets can post as the bot
// and sign what a button sends, so nothing in Slack gives a bot anything.

import { RetryAfter } from "../../durable/outbox.js";
import { slackApi, slackEscape, type SlackResult, slackTokenDead, slackUnanswered } from "../../slack-api/web-api.js";
import type { BotAppsAt } from "./bot-apps.js";
import { gone, KEPT_MS, tokenOfBot } from "./bot-events.js";
import { tell } from "./bot-heard.js";
import { links, settings } from "./tables.js";

/** Told once an ask, however often this is asked. Nothing where the bot's app or its owner is not in this Slack: the ask is in the app all the same. */
export async function askOwner(at: BotAppsAt, { bot, owner, needId, what }: { bot: string; owner: string; needId: string; what: string }): Promise<void> {
  const app = await tokenOfBot(at, bot);
  const user = links.slackOf(at.sql, owner);
  if (!app || !user || app.team !== settings.get(at.sql, "slackTeamId")) return;
  const opened = (await slackApi(app.token, "conversations.open", { users: user })) as SlackResult & { channel?: { id?: unknown } };
  if (slackUnanswered(opened)) throw new RetryAfter(`conversations.open: ${opened.error}`, opened.retryAfterMs ?? 0);
  if (slackTokenDead(opened)) return gone(at, app.attempt, app);
  const channel = opened.channel?.id;
  if (!opened.ok || typeof channel !== "string") return console.warn(JSON.stringify({ level: "warn", event: "slack.bot_ask_untold", bot, attempt: app.attempt, error: opened.error ?? "no_channel" }));
  const open = { label: "Open in OpenComputer", url: `${at.origin}/computer/work/t/${encodeURIComponent(bot)}` };
  at.sql.transaction(() => tell(at.sql, { attempt: app.attempt, place: `ask:${needId}`, channel, text: slackEscape(what), open }, { lasts: KEPT_MS }));
}
