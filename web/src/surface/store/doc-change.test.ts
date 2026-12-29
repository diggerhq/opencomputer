import { describe, expect, it } from 'vitest'
import type { DocRow, ProposalRow } from '@opencomputer/sdk/computer'
import { docChange, howMuch } from './doc-change'

const doc = (text: string, rev = 3) => ({ text, rev }) as DocRow
const edit = (text: string, more: object = {}) =>
  ({ type: 'edit', args: { baseRev: 3, text, ...more } }) as unknown as ProposalRow

describe('docChange', () => {
  it('shows what changes and a little around it, and leaves out the rest', () => {
    const was = ['y', 'z', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    const now = was.map((l) => (l === 'd' ? 'D' : l))
    const c = docChange(edit(now.join('\n')), doc(was.join('\n')))
    expect(c.lines).toEqual([
      '  ⋯',
      '  b',
      '  c',
      '- d',
      '+ D',
      '  e',
      '  f',
      '  ⋯',
    ])
    expect(howMuch(c)).toBe('Adds 1 line, removes 1')
  })

  it('is all added where there is no Doc yet', () => {
    const c = docChange(edit('a\nb', { baseRev: 0 }), undefined)
    expect(c).toMatchObject({ lines: ['+ a', '+ b'], removed: 0, stale: false })
  })

  it('says when the Doc moved since', () => {
    expect(docChange(edit('b'), doc('a', 4)).stale).toBe(true)
    expect(docChange(edit('b'), doc('a')).stale).toBe(false)
  })

  it('shows characters that would hide a change, and leaves emoji whole', () => {
    const c = docChange(edit('a\u202Eb\n👩‍💻 ok'), doc(''))
    expect(c.lines).toEqual(['+ a⟨U+202E⟩b', '+ 👩‍💻 ok'])
  })
})
