// Who is speaking and where, by name (work 048 U13). A person's message reaches
// the model after a header naming the sender and the conversation, and the
// bare `@U…` mentions in its text (the gateway decodes `<@U…>` to `@U…`) carry
// the person's name. Names come from SlackThread's cached lookups; a lookup
// that fails or is slow leaves the id and never holds the message.

import { takeTier } from '../tiers.js';

export interface Names {
  /** A person's Slack name, or undefined when it can't be had. */
  nameOf(id: string): Promise<string | undefined>;
  /** The conversation: `#name`, `a DM`, `a group DM`, or `channel C…`. */
  where(): Promise<string>;
}

/** A decoded user mention; not one already written as `<@U…>`. */
const MENTION = /(?<![\w<])@([UW][A-Z0-9]{6,})\b/g;
/** Distinct people looked up per message; more keep their ids. */
const MAX_LOOKUPS = 20;

/** How the model sees a person: name plus the mention it can write to notify them. */
export const person = (id: string, name?: string) => (name ? `${name} (<@${id}>)` : `<@${id}>`);

/** Whether a message mentions the bot; `inline`: only mid-message, maybe not addressed to it. */
export type Mentioned = boolean | 'inline';
/** Whether such a message speaks to the agent: not one said to others, nor one that names it on the way ("I'll ask @Name later"). Undefined: it came from where only the agent is spoken to. */
export const addresses = (mentioned?: Mentioned): boolean => mentioned === undefined || mentioned === true;

const MENTIONS: Record<string, string> = { true: 'mentions you', false: 'does not mention you', inline: 'mentions you mid-message' };

/** A message's text: `words` is what its sender wrote, for people to read; `input` is what the model reads: who sent it, the words, and the threads they link. */
export interface Said {
  words: string;
  input: string;
}

// Orders come from the sender alone. Apply the same whitespace rules to the complete
// model text as before separating linked threads from the words on the card.
export function messageParts(raw: string, linked: string) {
  const bang = raw.startsWith('!!');
  const strip = (s: string) => takeTier(bang ? s.slice(2).trim() : s);
  const { tier, rest: words } = strip(raw);
  return { bang, tier, words, body: linked ? strip(raw + linked).rest : words };
}

/** The text with mentions named; for the model, after `[Slack: from Sam (<@U…>) in #eng, mentions you]` and with the full message body. */
export async function labelled(names: Names, text: string, from: string, mentioned: Mentioned, body = text): Promise<Said> {
  const ids = [...new Set([from, ...[...body.matchAll(MENTION)].map((m) => m[1])])].slice(0, MAX_LOOKUPS);
  const [where, ...found] = await Promise.all([names.where(), ...ids.map((id) => names.nameOf(id))]);
  const known = new Map(ids.map((id, i) => [id, found[i]]));
  const named = (s: string) => s.replace(MENTION, (_, id: string) => (known.get(id) ? `@${person(id, known.get(id))}` : `<@${id}>`));
  const words = named(text);
  return { words, input: `[Slack: from ${person(from, known.get(from))} in ${where}, ${MENTIONS[String(mentioned)]}]\n${body === text ? words : named(body)}` };
}

/** What `conversations.info` says about a conversation, as the model reads it. */
export function describeChannel(id: string, ch?: { name?: string; is_im?: boolean; is_mpim?: boolean }): string {
  if (ch?.is_im) return 'a DM';
  if (ch?.is_mpim) return 'a group DM';
  return ch?.name ? `#${ch.name}` : `channel ${id}`;
}
