import { diffComm } from 'node-diff3'
import type { DocRow, ProposalRow } from '@opencomputer/sdk/computer'

// What a yes to a proposed `edit` does to a Doc. Its `args.text` is the whole Doc a yes writes, so what a
// person has to read is how it differs from the Doc there is.

export interface DocChange {
  /** The author's own label for it: their words, not what the change is. */
  said: string | null
  /** The lines that change, each with its mark, and a few around them. */
  lines: string[]
  added: number
  removed: number
  /** The Doc moved since: a yes would be refused. */
  stale: boolean
}

export const isEdit = (p: ProposalRow) => p.type === 'edit'

const AROUND = 2
const GAP = '  ⋯'

// Characters that show as nothing, or turn the ones after them around: a change could hide in them. The two
// joiners are part of how emoji and some scripts are written.
const HIDDEN = /(?![\t\r\u200C\u200D])[\p{Cc}\p{Cf}\u2028\u2029]/gu
const seen = (line: string) =>
  line.replace(
    HIDDEN,
    (c) =>
      `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`,
  )

const linesOf = (text: string) => (text ? text.split('\n') : [])

export function docChange(p: ProposalRow, doc: DocRow | undefined): DocChange {
  const { text, said, baseRev } = p.args ?? {}
  const lines: string[] = []
  let added = 0
  let removed = 0
  const parts = diffComm(
    linesOf(doc?.text ?? ''),
    linesOf(typeof text === 'string' ? text : ''),
  )
  parts.forEach((part, i) => {
    if (!part.common) {
      removed += part.buffer1.length
      added += part.buffer2.length
      lines.push(...part.buffer1.map((l) => `- ${seen(l)}`))
      lines.push(...part.buffer2.map((l) => `+ ${seen(l)}`))
      return
    }
    const same = part.common.map((l) => `  ${seen(l)}`)
    const after = i > 0 ? AROUND : 0
    const before = i < parts.length - 1 ? AROUND : 0
    if (same.length <= after + before + 1 && parts.length > 1)
      lines.push(...same)
    else {
      lines.push(...same.slice(0, after))
      if (parts.length > 1) lines.push(GAP)
      if (before) lines.push(...same.slice(-before))
    }
  })
  return {
    said: typeof said === 'string' && said.trim() ? said.trim() : null,
    lines,
    added,
    removed,
    stale: baseRev !== (doc?.rev ?? 0),
  }
}

const count = (n: number) => `${n} ${n === 1 ? 'line' : 'lines'}`

/** How much changes, in words: "Adds 2 lines, removes 1". */
export function howMuch({ added, removed }: DocChange): string {
  if (added && removed) return `Adds ${count(added)}, removes ${removed}`
  if (added) return `Adds ${count(added)}`
  if (removed) return `Removes ${count(removed)}`
  return 'No line changes'
}
