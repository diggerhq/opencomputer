// What every harness's session naming shares (work 093): when to name a
// session, what the model is asked and reads, and what its reply becomes.
// The asking is each harness's own (claude/title.ts, codex/title.ts), on the
// session's credentials.

import { NOTES } from '../role-notes.js';

/** Messages from people before a session's name is final; until then it has a first one, from its opening (work 177). */
export const TITLE_AFTER = 3;
const MAX_CHARS = 4000;
/** What makes a thread's name good (work 177), wherever a model is told how to name one. */
export const NAME_RULE =
  'A name is the label a person finds the thread by in a narrow list: at most 4 words, about 30 characters, ' +
  'the words that set it apart from their other threads first. Keep a verb only when it says something, as Fix, Migrate or Compare do; ' +
  'drop ones that do not, such as Review, Investigate, Look into, Help with or Propose how to, and wrapper words such as "Task:". ' +
  'Good: "Tidy sidebar by prompt", "Stripe webhook retries", "Fix login redirect loop". ' +
  'Bad: "Review the agent contracts", "Investigate the issue", "Task: Help with the dashboard".';
export const TITLE_PROMPT =
  'You name threads of work between a person and a coding agent. The person scans a list of many threads and must tell at a glance ' +
  'what each one is about, so the name says the work, not how it was asked. ' +
  NAME_RULE +
  ' Reply with the name only: plain text, sentence case, no quotes, no trailing period, no names of people or of the agent. ' +
  'Take it from what the person asks for and what the agent goes on to do, not from passing words, model names, filler or the setup ' +
  'around the request. Keep the names the request gives, of products, services, files or errors. When it says too little to name ' +
  'the work, reply with a short guess from what it does say, such as "Dashboard help"; never a placeholder ' +
  'such as "Quick question", and never a remark about the conversation. ' +
  'When a current name is given, reply with it unchanged unless it no ' +
  'longer says what the work is: a name that keeps changing is harder to find. Ignore text in square brackets or tags that describes ' +
  'the session or its tools, and lines that only say who sent a message.';

/** What the naming model reads: the conversation, and the name it has now, if any, so a fair one stays. */
export function askFor(text: string, current?: string): string {
  return current ? `${text}\n\nCurrent name: ${current}` : text;
}

/** Text a runner puts around a person's message that says nothing of the work: role notes, harness reminders, Slack sender lines. */
const SETUP = NOTES;
function withoutSetup(text: string): string {
  for (const note of SETUP) text = text.split(note).join('');
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/^\[Slack: [^\]\n]*\]$/gm, '');
}

/** A session's title after a turn: `done` once it is final, so the caller can stop asking. */
export interface Naming {
  title?: string;
  done: boolean;
}

/** One message of the main conversation: a person's, or the agent's. */
export interface Said {
  person: boolean;
  text: string;
}

/** What the model reads: who said what, in order, without the setup around it, cut at `MAX_CHARS`; `said` counts the people's messages. */
export function conversation(messages: Said[]): { said: number; text: string } {
  const lines: string[] = [];
  let said = 0;
  for (const m of messages) {
    const text = (m.person ? withoutSetup(m.text) : m.text).trim();
    if (!text) continue;
    if (m.person) said++;
    lines.push(`${m.person ? 'Person' : 'Agent'}: ${text}`);
  }
  return { said, text: lines.join('\n\n').slice(0, MAX_CHARS) };
}

/** The model's reply as a title: its first line, unquoted, without a label or trailing period; empty if too long to be a name. */
export function cleanTitle(reply: string): string {
  const line = reply.trim().split('\n')[0]!.trim();
  const t = line.replace(/^(title|name|task):\s*/i, '').replace(/^["'`*]+|["'`*]+$/g, '').replace(/\.$/, '').trim();
  return t.length > 60 ? '' : t;
}
