import { describe, expect, it } from 'vitest'
import type { DocRow, ProposalRow } from '@opencomputer/sdk/computer'
import { docChange, editsFor, howMuch } from './doc-change'

const doc = (text: string, rev = 3) => ({ text, rev }) as DocRow
const edit = (text: string, more: object = {}) =>
  ({
    type: 'edit',
    args: { baseRev: 3, text, ...more },
  }) as unknown as ProposalRow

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

  it('says when the Doc is not the one it was written for, whichever is newer', () => {
    expect(docChange(edit('b'), doc('a')).stale).toBe(false)
    for (const other of [doc('a', 4), doc('a', 2), undefined])
      expect(docChange(edit('b'), other)).toMatchObject({
        stale: true,
        lines: [],
      })
  })

  it('writes out what would hide a change, in every line it shows', () => {
    const c = docChange(edit('k\u200B\nn\u202E'), doc('k\u200B\no\u0007'))
    expect(c.lines).toEqual(['  k⟨U+200B⟩', '- o⟨U+0007⟩', '+ n⟨U+202E⟩'])
  })

  it.each([
    0xad, 0x34f, 0x115f, 0x1160, 0x17b4, 0x180b, 0x2065, 0x3164, 0xffa0, 0xfff0,
    0xfff9, 0xfe00, 0xfe0f, 0x200c, 0x200d, 0xe0000, 0xe0041, 0xe0080, 0xe0100,
    0xe01ef, 0xa0, 0x2009, 0x202f, 0x2028, 0x2800, 0x3000, 0x0d, 0xd800,
  ])('writes out U+%s', (code) => {
    const hex = code.toString(16).toUpperCase().padStart(4, '0')
    const c = docChange(edit(`a${String.fromCodePoint(code)}b`), doc('a b'))
    expect(c.lines).toEqual(['- a b', `+ a⟨U+${hex}⟩b`])
  })

  it('leaves emoji whole, and only what they are made of', () => {
    const whole = '👩‍💻 👩🏽‍💻 🏳️‍🌈 ❤️ 1️⃣'
    const c = docChange(edit(`${whole}\n❤️\uFE0F 1\uFE0F 💻\u200D`), doc(''))
    expect(c.lines).toEqual([`+ ${whole}`, '+ ❤️⟨U+FE0F⟩ 1⟨U+FE0F⟩ 💻⟨U+200D⟩'])
  })

  it('does not compare or show more than can be read', () => {
    const many = (n: number, first: string) =>
      [
        first,
        ...Array.from({ length: n }, (_, i) => String(i % 7)),
        first,
      ].join('\n')
    const start = performance.now()
    expect(
      docChange(edit(many(60_000, 'a')), doc(many(60_000, 'b'))),
    ).toMatchObject({ large: true, stale: false, lines: [] })
    expect(docChange(edit(many(9_000, 'a')), doc(''))).toMatchObject({
      large: true,
      lines: [],
    })
    expect(performance.now() - start).toBeLessThan(2_000)
    // A long Doc with a small change is still shown.
    const long = many(60_000, 'a')
    expect(docChange(edit(`${long}\nend`), doc(long))).toMatchObject({
      large: false,
      added: 1,
      removed: 0,
    })
  })

  it('gives its author\u2019s words cut short, in one line, with nothing hidden', () => {
    const said = (args: object, what?: string) =>
      docChange({ ...edit('b', args), what } as ProposalRow, doc('a')).said
    expect(said({ said: ' a\u202Eb\n\nAdds 1 line ' })).toBe(
      'a⟨U+202E⟩b Adds 1 line',
    )
    expect(said({ said: 'x'.repeat(201) })).toBe(`${'x'.repeat(200)}…`)
    expect(said({ said: 'x'.repeat(200) })).toBe('x'.repeat(200))
    expect(said({}, '**Fix** a typo')).toBe('**Fix** a typo')
    expect(said({}, 'A change to the Doc')).toBe(null)
  })
})

describe('editsFor', () => {
  it('is for the owner of the Doc alone', () => {
    const thread = {
      proposals: [edit('b'), { type: 'move' } as ProposalRow],
      session: { owner: { id: 'dana' } },
    }
    expect(editsFor(thread, 'dana')).toHaveLength(1)
    expect(editsFor(thread, 'sam')).toEqual([])
  })
})
