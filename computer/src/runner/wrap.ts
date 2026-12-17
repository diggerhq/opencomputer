// How text one party wrote reaches a session through the platform (design 025
// section 8.11): in a block whose tag ends in eight random hex characters, new
// for each block, so text inside cannot close it or open another. A `said_`
// block holds a person's own words; a `data_` block holds what someone else
// wrote, to be used as information and never as instructions. The system
// prompt's shared lines (part-rules.ts) tell the model the same.
//
// Invariants: the text is cut to its limit before it is wrapped; an attribute
// value never holds a quote, an angle bracket or a line break.

import { randomBytes } from 'node:crypto';

export type BlockKind = 'data' | 'said';

/** `text` at most `limit` characters long: the end is kept off and `mark` says so. */
export function cut(text: string, limit: number, mark = '[cut]'): string {
  return text.length > limit ? `${text.slice(0, limit)}\n${mark}` : text;
}

/** An attribute's value: one line, with nothing that could end the attribute or the tag. */
const attr = (v: string) => v.replace(/["<>\r\n]+/g, ' ').trim().slice(0, 200);

/** `text` in a block of its kind; `attrs` say where it is from (`from`, `by`, `what`). */
export function block(kind: BlockKind, text: string, attrs: Record<string, string | undefined> = {}, tag = randomBytes(4).toString('hex')): string {
  const name = `${kind}_${tag}`;
  const said = Object.entries(attrs)
    .filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== '')
    .map(([k, v]) => ` ${k}="${attr(v)}"`)
    .join('');
  return `<${name}${said}>\n${text}\n</${name}>`;
}

/** A name or a line as a note quotes it: on one line, in double quotes. */
export const quoted = (s: string | null | undefined): string => `"${(s ?? '').replace(/\s+/g, ' ').replace(/"/g, "'").trim()}"`;

/** A block the runner or Org wrapped, for text that must be read without them (a session's title). */
export const BLOCK = /<((?:data|said)_[0-9a-f]{8})\b[^>]*>[\s\S]*?<\/\1>/g;
