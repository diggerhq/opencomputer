// What a published bot's agent reads of a message in Slack (design 031, 6.5): the words of who wrote it, and beside
// them, marked as others' words, what they forwarded and what the thread said since the bot last took a message there.
//
// Invariants:
// - only the message's own text is the speaker's. A forwarded message and the thread above are blocks of their own,
//   which nobody can open or close by typing;
// - each message from above says whose it is: someone the bot answers, someone it does not, or an app. It is one line,
//   which begins with that mark, so nobody can write a line of another's: what they wrote, called a file or call
//   themselves has no line break left, and a name no brackets and no `@`;
// - nothing in it is an order to the platform: no `!` and no model tier is read, so none is taken off either.

import { MESSAGE_TEXT_MAX } from "../org/contract.js";
import type { CalvinSlackFile } from "../../host-protocol/slack-file.js";
import { peopleIn, saidIn } from "../../slack-api/model-text.js";
import { cap, forwardedLinked, type Linked, type LinkedMessage } from "../../slack-api/threads.js";
import { decodeSlack, forwardedMessages, PERSON_SUBTYPES } from "../../slack-api/web-api.js";
import type { Names } from "./names.js";

/** A message as Slack has it. Every field is what Slack sent, whatever that is. */
export type Copy = Partial<Record<"type" | "subtype" | "ts" | "thread_ts" | "user" | "text" | "bot_id" | "app_id" | "bot_profile" | "username" | "team" | "user_team" | "source_team" | "edited" | "files" | "attachments", unknown>>;

/** What of the thread above is given: the newest, up to this many and this long in all. */
export const ABOVE_MAX = 40;
const ABOVE_CHARS = 16_000;

/** All that a reader may take for the end of a line. */
const BREAKS = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/g;
const oneLine = (s: string): string => s.replace(BREAKS, " ⏎ ");
/** What someone, or an app, calls itself: no mark of ours, and nobody's id, can be read in it. */
const plainName = (s: string): string => s.normalize("NFKC").replace(BREAKS, " ").replace(/[[\](){}<>@]/g, "").trim().slice(0, 80);

/** Slack marks what an app wrote with one of these, also when it wrote it as a person who let it. */
export const byAnApp = (m: Copy): boolean => Boolean(m.bot_id || m.app_id || m.bot_profile);

/** Whether it is somebody's word, an app's too: not Slack's own line that one joined, or the topic changed. */
export const isSaid = (m: Copy): boolean => m.type === "message" && (m.subtype === undefined || m.subtype === "bot_message" || PERSON_SUBTYPES.has(m.subtype as string));

/** The newest of the thread above, the oldest first, and the message that began it. `answers`: whether the bot answers that Slack user. `unread`: there was more between those two than was read, so nobody knows how many are left out. */
export function above(all: Copy[], answers: (user: string) => boolean, where: string, unread: boolean): Linked[] {
  const shown = (m: Copy): LinkedMessage => {
    const files = namesOf(m.files).map(oneLine);
    return { name: nameOf(m, answers), ts: m.ts as string, text: cap(oneLine(decodeSlack(typeof m.text === "string" ? m.text : ""))) || "(no text)", ...(files.length ? { files } : {}) };
  };
  const messages: LinkedMessage[] = [];
  let chars = 0;
  for (const m of all.slice(-ABOVE_MAX).reverse()) {
    const next = shown(m);
    if ((chars += next.text.length) > ABOVE_CHARS) break;
    messages.unshift(next);
  }
  let skipped = all.length - messages.length;
  const first = skipped && all[0]!.ts === all[0]!.thread_ts ? shown(all[0]!) : null;
  if (first) skipped--;
  if (skipped && !unread) messages[0]!.skipped = skipped;
  if (first) messages.unshift(first);
  return messages.length || unread ? [{ url: "", ok: true, here: true, marked: true, where, messages, ...(unread ? { unread: true } : {}) }] : [];
}

/** Whose word it is, then who: a person by their id, which the text's names are put to (model-text.ts). */
function nameOf(m: Copy, answers: (user: string) => boolean): string {
  if (!byAnApp(m) && typeof m.user === "string") return `[${answers(m.user) ? "someone you answer" : "not someone you answer"}] @${m.user}`;
  const called = (m.bot_profile as { name?: unknown } | null | undefined)?.name ?? m.username;
  return `[an app] ${(typeof called === "string" && plainName(called)) || "a bot"}`;
}

const namesOf = (files: unknown): string[] => (Array.isArray(files) ? (files as (CalvinSlackFile | null)[]).map((f) => f?.name ?? f?.title ?? "a file") : []);

/** The turn's text. Null: there is nothing in it, as when someone only wrote the bot's name. */
export async function turnText(m: Copy, me: string, where: string, linked: Linked[], names: Pick<Names, "ask" | "of">): Promise<string | null> {
  const raw = typeof m.text === "string" ? m.text : "";
  const own = new RegExp(`<@${me}(?:\\|[^>]*)?>`, "g");
  const at = raw.trimStart().search(own);
  const words = decodeSlack(raw.replace(own, "")).trim();
  const files = namesOf(m.files);
  const forwarded = forwardedLinked(Array.isArray(m.attachments) ? forwardedMessages((m.attachments as Parameters<typeof forwardedMessages>[0] & object).filter(Boolean)) : []).map((l) => (l.ok ? { ...l, messages: l.messages.map((one) => ({ ...one, name: plainName(one.name) || "someone" })) } : l));
  if (!words && !files.length && !forwarded.length) return null;
  const from = m.user as string;
  const text = [words, ...(files.length ? [`[Files attached: ${files.join(", ")}. You cannot open a file from Slack.]`] : [])].filter(Boolean).join("\n\n");
  const mentioned = at === 0 ? true : at > 0 ? "inline" : false;
  const people = peopleIn(text, from, [...forwarded, ...linked]);
  await names.ask(people);
  const called = Object.fromEntries(Object.entries(names.of(people, "", true).people).map(([id, name]) => [id, plainName(name)]));
  const compose = (blocks: Linked[]) => saidIn({ text, from, linked: blocks, mentioned, names: called, where, ordersNothing: true }).text;
  const whole = compose([...forwarded, ...linked]);
  return whole.length <= MESSAGE_TEXT_MAX ? whole : compose([]).slice(0, MESSAGE_TEXT_MAX);
}
