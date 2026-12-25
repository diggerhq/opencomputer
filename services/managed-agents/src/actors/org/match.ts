// How search matches and ranks a name (work 193). The web app matches what it already holds by the same
// rules (web/src/surface/ui/find-text.ts): change both.

/** Without case or accents, in any script: SQLite's `lower` and `LIKE` know only ASCII. */
export const fold = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export const wordsOf = (q: string): string[] => fold(q).split(/\s+/).filter(Boolean).slice(0, 10);

/**
 * How well `name` answers `words` (folded), 0 best: the name itself, its beginning, the beginning of
 * its words, anywhere in it, and last anywhere in it and `also`, what it is known by besides. Null
 * when a word is in neither.
 */
export function rank(words: string[], name: string, also = ""): number | null {
  if (words.length === 0) return null;
  const n = fold(name).trim();
  const q = words.join(" ");
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  const starts = [...n.split(/\s+/), ...n.split(/[^\p{L}\p{N}]+/u)];
  if (words.every((w) => starts.some((s) => s.startsWith(w)))) return 2;
  if (words.every((w) => n.includes(w))) return 3;
  const all = `${n} ${fold(also)}`;
  return words.every((w) => all.includes(w)) ? 4 : null;
}

/** What a result is known by besides its title: a pull request as `repo #12`, a file or page by its path. */
export function refWords(kind: string, ref: string): string {
  const pull = kind === "pr" ? /([^/]+)\/pull\/(\d+)/.exec(ref) : null;
  return pull ? `${pull[1]!} #${pull[2]!} ${pull[1]!}#${pull[2]!}` : ref.replace(/^https?:\/\//, "");
}
