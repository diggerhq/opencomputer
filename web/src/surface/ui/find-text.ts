// How search matches and ranks a name, and where words are in a text (work 193). The server ranks by
// the same rules (services/managed-agents/src/actors/org/match.ts): change both.

/** Without case or accents, in any script. */
export const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

export const wordsOf = (q: string): string[] => fold(q).split(/\s+/).filter(Boolean).slice(0, 10)

/** How well `name` answers `words`, 0 best; null when a word is in neither it nor `also`. */
export function rank(words: string[], name: string, also = ''): number | null {
  if (!words.length) return null
  const n = fold(name).trim()
  const q = words.join(' ')
  if (n === q) return 0
  if (n.startsWith(q)) return 1
  const starts = [...n.split(/\s+/), ...n.split(/[^\p{L}\p{N}]+/u)]
  if (words.every((w) => starts.some((s) => s.startsWith(w)))) return 2
  if (words.every((w) => n.includes(w))) return 3
  const all = `${n} ${fold(also)}`
  return words.every((w) => all.includes(w)) ? 4 : null
}

/** Where any of `words` (folded) is in `text`, as [from, to] in the text as it is, in order and apart. */
export function spansOf(text: string, words: string[]): [number, number][] {
  // Folding changes lengths: which character of `text` each one of `t` came from.
  let t = ''
  const from: number[] = []
  let i = 0
  for (const c of text) {
    const f = /\s/.test(c) ? ' ' : fold(c)
    for (let k = 0; k < f.length; k++) from.push(i)
    t += f
    i += c.length
  }
  from.push(text.length)
  const all: [number, number][] = []
  for (const w of words)
    if (w) for (let a = t.indexOf(w); a >= 0; a = t.indexOf(w, a + w.length)) all.push([from[a], from[a + w.length]])
  all.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const out: [number, number][] = []
  for (const [a, b] of all) {
    const last = out[out.length - 1]
    if (last && a < last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

/** The words a message shows, without its markdown. */
export const plain = (text: string): string =>
  text
    .replace(/^```.*$/gm, '')
    .replace(/^\s*\|?[\s|:-]*-{3,}[\s|:-]*$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/^\s*\|\s*|\s*\|\s*$/gm, '')
