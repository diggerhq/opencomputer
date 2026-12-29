import type { ToolDefinition } from './api'

// What changed in a tool's definition, for a person to judge: agents read these words as instructions.

export type Piece = { text: string; new: boolean }

/** Past this many words a comparison word by word takes too long, and says little. */
const WORDS_MAX = 600

/**
 * `now` in pieces, the words that `before` does not have marked; null when either is too long to compare.
 * The other way round it marks what was taken out, which can change the meaning as much: "Never delete files".
 */
export function marked(before: string, now: string): Piece[] | null {
  const a = before.match(/\S+/g) ?? []
  const b = now.match(/\S+/g) ?? []
  if (a.length > WORDS_MAX || b.length > WORDS_MAX) return null
  // The longest run of words both have, in order.
  const common = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  )
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i][j] =
        a[i] === b[j]
          ? common[i + 1][j + 1] + 1
          : Math.max(common[i + 1][j], common[i][j + 1])
  const isNew = new Array<boolean>(b.length).fill(true)
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) {
      isNew[j] = false
      i++
      j++
    } else if (common[i + 1][j] >= common[i][j + 1]) i++
    else j++
  }
  const pieces: Piece[] = []
  const add = (text: string, fresh: boolean) => {
    const last = pieces[pieces.length - 1]
    if (last?.new === fresh) last.text += text
    else if (text) pieces.push({ text, new: fresh })
  }
  // The space between two words is new only when both are.
  let word = 0
  for (const text of now.match(/\s+|\S+/g) ?? [])
    if (text.trim()) add(text, isNew[word++])
    else add(text, !!isNew[word - 1] && !!isNew[word])
  return pieces
}

export type Input = { name: string; about: string }

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

const inputsOf = (definition: ToolDefinition) =>
  object(object(definition.inputSchema).properties)

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** The inputs that came, changed or went, and the names of whatever else is different. */
export function changes(before: ToolDefinition, now: ToolDefinition) {
  const was = inputsOf(before)
  const is = inputsOf(now)
  const input = (name: string): Input => {
    const about = object(is[name]).description
    return { name, about: typeof about === 'string' ? about : '' }
  }
  const added = Object.keys(is).filter((name) => !(name in was))
  const changed = Object.keys(is).filter(
    (name) => name in was && !same(was[name], is[name]),
  )
  const removed = Object.keys(was).filter((name) => !(name in is))
  const rest = [...new Set([...Object.keys(before), ...Object.keys(now)])]
    .filter((key) => key !== 'description' && key !== 'inputSchema')
    .filter((key) => !same(before[key], now[key]))
  // An input schema can differ in more than its inputs, such as which of them are required.
  if (
    !same(before.inputSchema, now.inputSchema) &&
    !added.length &&
    !changed.length &&
    !removed.length
  )
    rest.push('inputSchema')
  return {
    added: added.map(input),
    changed: changed.map(input),
    removed,
    rest,
  }
}
