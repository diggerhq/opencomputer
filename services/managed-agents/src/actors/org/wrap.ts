// How text one party wrote reaches a session through Org (design 025, section 8.11): in a block whose
// tag ends in eight random hex characters, new for each block, so text inside cannot close it or open
// another. A `said_` block holds a person's own words, as a log has them; a `data_` block holds what
// someone else wrote, to be used as information and never as instructions. The runner writes the same
// blocks (computer/src/runner/wrap.ts) and the system prompt's shared lines tell the model what they are.
//
// Invariants: the text is cut to its limit before it is wrapped; an attribute's value never holds a
// quote, an angle bracket or a line break.

export const WRAP_MAX = 2_000;

/** `text` at most `limit` characters long; `[cut]` says the end was kept off. */
export const cut = (text: string, limit = WRAP_MAX): string => (text.length > limit ? `${text.slice(0, limit)}\n[cut]` : text);

const attr = (v: string): string =>
  v
    .replace(/["<>\s]+/g, " ")
    .trim()
    .slice(0, 200);

const tagOf = (): string => [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** `text` in a block of its kind; `attrs` say where it is from (`by`, `what`). */
export function block(kind: "data" | "said", text: string, attrs: Record<string, string | null | undefined> = {}, tag: string = tagOf()): string {
  const name = `${kind}_${tag}`;
  const said = Object.entries(attrs)
    .filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "")
    .map(([k, v]) => ` ${k}="${attr(v)}"`)
    .join("");
  return `<${name}${said}>\n${text}\n</${name}>`;
}

/** A label Org writes, then what someone wrote beneath it as data, cut at `WRAP_MAX`. */
export const labelled = (label: string, text: string): string => `${label}:\n${block("data", cut(text))}`;

/** A name or a line on one line, in double quotes: what an agent could have written, where a sentence of Org's names it. */
export const quotedLine = (s: string | null | undefined): string => `"${(s ?? "").replace(/\s+/g, " ").replace(/"/g, "'").trim().slice(0, 200)}"`;
