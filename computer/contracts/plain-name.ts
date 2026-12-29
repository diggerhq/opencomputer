// A person's or a server's name for something, for a sentence of ours that a model reads: it can end neither the line nor
// the quotes it stands in.

const NAME_MAX = 80;
/** What closes a quote, looks as if it did, or keeps ours from closing. */
const QUOTES = /["\\\u00ab\u00bb\u02ba\u02dd\u02ee\u05f4\u201c-\u201f\u2033\u2036\u275d\u275e\u3003\u301d-\u301f\uff02\uff3c\u{1f676}-\u{1f678}]/gu;

/** A name on one line, short, and without the quotes it is put between; empty when nobody could see it. */
export const plainName = (name: string): string =>
  name.replace(/[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]+/gu, ' ').replace(QUOTES, "'")
    .trim().slice(0, NAME_MAX).replace(/\p{Cs}$/u, '').trim();
