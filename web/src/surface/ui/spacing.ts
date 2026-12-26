import type { Item } from '../store/transcript'

// The space above each row of a conversation, in px. It says what belongs
// together: least between a turn's work line and what it led to, a paragraph's
// between messages of one turn, most before the person speaks again.
const CLOSE = 8
const PARAGRAPH = 12
const APART = 16
const TURN = 28

/** What a row draws: an item, or a day's name. */
export type RowKind = Item['kind'] | 'day'

const mine = (k?: RowKind) => k === 'user' || k === 'sent'
const boxed = (k?: RowKind) => k === 'ask' || k === 'file' || k === 'subagents'

/**
 * The space above a row, given the row before it. The first row has what it
 * most likely keeps once earlier rows land above it, so its height holds.
 */
export function gapAbove(prev: RowKind | undefined, row: RowKind): number {
  if (row === 'day') return TURN
  if (prev === 'day') return APART
  // A summary's line of its own stands in the space above it; an opened turn follows as if the line were not there.
  if (row === 'summary') return TURN
  if (prev === 'summary') return row === 'user' || row === 'sent' ? TURN : 0
  if (mine(row)) return mine(prev) ? PARAGRAPH : TURN
  if (row === 'line') return prev === 'work' || prev === 'line' ? CLOSE : APART
  if (row === 'agent') return prev === 'work' ? CLOSE : prev === 'agent' ? PARAGRAPH : APART
  if (row === 'work' ? boxed(prev) : prev === 'work') return PARAGRAPH
  return APART
}
