// Words of an agent's that a person reads beside a choice of theirs: one line of plain text, with nothing in it to press
// and nothing that shows as other than it is. Whoever shows it shows it as text, never as Markdown.

/**
 * `s` on one line of at most `max` characters: no markdown marks, no address, no character that is not seen or turns the
 * text around. May be empty. What is taken away can leave another mark or address behind (`[a]*(//b)`, `_*_a_*_`), so it
 * is stripped until nothing more goes; and it is cut last, since "(link)" may be longer than what it stands for.
 */
export function plainLine(s: string, max: number): string {
  let line = s.normalize("NFC").replace(MARKS, "").replace(/[\p{Zl}\p{Zp}\p{Cc}\s]+/gu, " ").replace(/[\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, "");
  for (let before = ""; before !== line; ) {
    before = line;
    line = strip(line);
  }
  return [...line].slice(0, max).join("").trim();
}

/** What makes a line a heading or an item of a list. */
const MARKS = /^[ \t]*(?:(?:#{1,6}|[-+*]|\d+\.)[ \t]+)+(?=\S)/gm;

const strip = (line: string): string =>
  line
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<?\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|(?:mailto|tel|sms|javascript|data|file):)[^\s>]*>?/gi, "(link)")
    .replace(/(^|[\s("'])\/\/[^\s>]+/g, "$1(link)")
    .replace(/[*`<>|]|~~|__/g, "")
    .replace(MARKS, "")
    .replace(/ {2,}/g, " ")
    .trim();
