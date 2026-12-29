import { diffComm } from 'node-diff3'
import type { DocRow, ProposalRow } from '@opencomputer/sdk/computer'

// What a yes to a proposed `edit` does to a Doc. Its `args.text` is the whole Doc a yes writes, so what a
// person has to read is how it differs from the Doc there is.

export interface DocChange {
  /** What its author calls it, cut short: their words, not what the change is. */
  said: string | null
  /** The lines that change, each with its mark, and a few around them. None when `stale` or `large`. */
  lines: string[]
  added: number
  removed: number
  /** The Doc moved since: a yes would be refused. */
  stale: boolean
  /** Too much to compare or to read here, so no yes is offered here. */
  large: boolean
}

export const isEdit = (p: ProposalRow) => p.type === 'edit'

/** Changes of a page's own Doc that wait for the reader's yes. Only its owner can give one. */
export const editsFor = (
  thread: { proposals: ProposalRow[]; session: { owner: { id: string } } },
  me: string,
) => (thread.session.owner.id === me ? thread.proposals.filter(isEdit) : [])

/** What a change is called wherever one is offered. Its author's words are shown only as theirs. */
export const editLabel = (bot: boolean) =>
  bot ? 'A change to this bot’s instructions' : 'A change to the Doc'

/** The most pairs of lines compared, as where the Doc is saved: 4,000 lines against 4,000. */
const PAIRS_MAX = 16_000_000
const SHOWN_MAX = 5_000
const SAID_MAX = 200
const AROUND = 2
const GAP = '  ⋯'

// Characters that show as nothing, look like a plain space, or turn the ones after them around: a change could hide
// in them, so they are written out. An emoji is matched first, whole, with the ones it is made of.
const HIDDEN =
  /(\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)?(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)?)*|[0-9#*]\uFE0F\u20E3)|(?![\t ])[\p{Cc}\p{Cf}\p{Cs}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu
const seen = (line: string) =>
  line.replace(HIDDEN, (c: string, emoji?: string) =>
    emoji
      ? c
      : `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`,
  )

// What the platform itself writes as an edit's `what`; any other is its author's.
const OURS = [
  'A change to the Doc',
  'A change to lines you wrote in the Doc',
  "Change lines you wrote in this bot's instructions",
]

function saidOf(p: ProposalRow): string | null {
  const { said } = p.args ?? {}
  const words =
    typeof said === 'string' && said.trim()
      ? said
      : p.what && !OURS.includes(p.what)
        ? p.what
        : ''
  const all = [...words.trim().replace(/[ \t\r\n]+/g, ' ')]
  if (!all.length) return null
  return (
    seen(all.slice(0, SAID_MAX).join('')) + (all.length > SAID_MAX ? '…' : '')
  )
}

const linesOf = (text: string) => (text ? text.split('\n') : [])

type Part =
  | { common: string[] }
  | { common?: undefined; was: string[]; now: string[] }

/** Null when there is too much to compare. */
function compare(was: string[], now: string[]): Part[] | null {
  let head = 0
  while (head < was.length && head < now.length && was[head] === now[head])
    head++
  let tail = 0
  while (
    tail < Math.min(was.length, now.length) - head &&
    was[was.length - 1 - tail] === now[now.length - 1 - tail]
  )
    tail++
  const a = was.slice(head, was.length - tail)
  const b = now.slice(head, now.length - tail)
  if (a.length * b.length > PAIRS_MAX) return null
  const parts: Part[] = []
  if (head) parts.push({ common: was.slice(0, head) })
  for (const p of diffComm(a, b))
    parts.push(
      p.common ? { common: p.common } : { was: p.buffer1, now: p.buffer2 },
    )
  if (tail) parts.push({ common: was.slice(was.length - tail) })
  return parts
}

export function docChange(p: ProposalRow, doc: DocRow | undefined): DocChange {
  const { text, baseRev } = p.args ?? {}
  const none = { said: saidOf(p), lines: [], added: 0, removed: 0 }
  if (baseRev !== (doc?.rev ?? 0)) return { ...none, stale: true, large: false }
  const parts = compare(
    linesOf(doc?.text ?? ''),
    linesOf(typeof text === 'string' ? text : ''),
  )
  const changed = (parts ?? []).filter((part) => !part.common)
  const removed = changed.reduce((n, part) => n + part.was.length, 0)
  const added = changed.reduce((n, part) => n + part.now.length, 0)
  if (!parts || added + removed > SHOWN_MAX)
    return { ...none, stale: false, large: true }

  const lines: string[] = []
  parts.forEach((part, i) => {
    if (!part.common) {
      for (const l of part.was) lines.push(`- ${seen(l)}`)
      for (const l of part.now) lines.push(`+ ${seen(l)}`)
      return
    }
    const { common } = part
    const same = (from: number, to: number) => {
      for (const l of common.slice(from, to)) lines.push(`  ${seen(l)}`)
    }
    const after = i > 0 ? AROUND : 0
    const before = i < parts.length - 1 ? AROUND : 0
    if (parts.length === 1) return
    if (common.length <= after + before + 1) return same(0, common.length)
    same(0, after)
    lines.push(GAP)
    same(common.length - before, common.length)
  })
  return { said: none.said, lines, added, removed, stale: false, large: false }
}

const count = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`

/** How much changes, in words: "Adds 2 lines, removes 1". */
export function howMuch({ added, removed }: DocChange): string {
  if (added && removed) return `Adds ${count(added)}, removes ${removed}`
  if (added) return `Adds ${count(added)}`
  if (removed) return `Removes ${count(removed)}`
  return 'No line changes'
}
