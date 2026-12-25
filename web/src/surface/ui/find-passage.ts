import { passageKey } from '../store/passage'

// A passage in a drawn message, by its words. Only the letters are compared, so a passage is found
// whatever the blocks, spaces and line ends between them.

// The screen's own furniture is not the message's words.
const SKIP = '[data-msg-line], [data-msg-acts], [data-nocopy], button, .sr-only'
const BLOCK = 'p, li, h1, h2, h3, h4, h5, h6, pre, td, th, blockquote, div'

interface Words {
  // The text without its spaces, where each letter is, and whether a space or a new block comes before it.
  bare: string
  where: [Text, number][]
  gap: boolean[]
}

function wordsOf(root: HTMLElement): Words {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  })
  const w: Words = { bare: '', where: [], gap: [] }
  let block: Element | null = null
  let space = false
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    const b = n.parentElement?.closest(BLOCK) ?? null
    if (b !== block) space = true
    block = b
    const s = n.nodeValue ?? ''
    for (let i = 0; i < s.length; i++) {
      if (/\s/.test(s[i])) {
        space = true
        continue
      }
      w.bare += s[i]
      w.where.push([n, i])
      w.gap.push(space)
      space = false
    }
  }
  return w
}

const read = (w: Words, a: number, b: number): string => {
  let out = ''
  for (let i = a; i < b; i++) out += (w.gap[i] && i > a ? ' ' : '') + w.bare[i]
  return out
}

// Where the passage `q` is, as [first letter, one past the last].
function find(w: Words, q: string): [number, number] | null {
  const parts = q
    .split('…')
    .map((t) => t.replace(/\s+/g, ''))
    .filter(Boolean)
  if (!parts.length) return null
  const a = w.bare.indexOf(parts[0])
  if (a < 0) return null
  let b = a + parts[0].length
  for (const p of parts.slice(1)) {
    const next = w.bare.indexOf(p, b)
    if (next < 0) return null
    b = next + p.length
  }
  return [a, b]
}

function rangeOf(w: Words, a: number, b: number): Range {
  const r = document.createRange()
  r.setStart(...w.where[a])
  r.setEnd(w.where[b - 1][0], w.where[b - 1][1] + 1)
  return r
}

export function findPassage(root: HTMLElement, q: string): Range | null {
  const w = wordsOf(root)
  const at = find(w, q)
  return at && rangeOf(w, ...at)
}

/**
 * The part of `range` inside message `root`, and the words that name it. Words the message says more than
 * once are named with those before them, so the address leads to the ones selected.
 */
export function passageIn(root: HTMLElement, range: Range): { q: string; range: Range } | null {
  const w = wordsOf(root)
  let a = -1
  let b = -1
  w.where.forEach(([n, i], k) => {
    if (range.comparePoint(n, i) < 0 || range.comparePoint(n, i + 1) > 0) return
    if (a < 0) a = k
    b = k + 1
  })
  if (a < 0) return null
  const own = rangeOf(w, a, b)
  for (let from = a; ; ) {
    const q = passageKey(read(w, from, b))
    const at = find(w, q)
    if ((at && at[0] === from && at[1] === b) || from === 0) return { q, range: own }
    do from--
    while (from > 0 && !w.gap[from])
  }
}
