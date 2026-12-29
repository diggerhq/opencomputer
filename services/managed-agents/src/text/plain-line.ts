// Words of an agent's that a person reads beside a choice of theirs: one line of plain text, with nothing in it to press
// and nothing that shows as other than it is.

/** `s` on one line: no markdown marks, no address, no character that is not seen or turns the text around. May be empty. */
export function plainLine(s: string): string {
  return s
    .normalize("NFC")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<?\b[a-z][a-z0-9+.-]*:\/\/[^\s>]*>?/gi, "(link)")
    .replace(/[\p{Zl}\p{Zp}\p{Cc}\s]+/gu, " ")
    .replace(/[\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, "")
    .replace(/[*`<>|]|~~|__/g, "")
    .replace(/(^| )(#{1,6}|[-+]|\d+\.) (?=\S)/, "$1")
    .replace(/ {2,}/g, " ")
    .trim();
}
