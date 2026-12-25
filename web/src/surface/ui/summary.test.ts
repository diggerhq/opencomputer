import { describe, expect, it } from 'vitest'
import { inline, linked, parseSummary, plain } from './summary'

// The reader of a format agents write and the server checks (work 189).
describe('parseSummary', () => {
  it('reads paragraphs and plain bullets', () => {
    expect(parseSummary('One\nline.\n\n- a\n- b\n  goes on')).toEqual([
      { kind: 'text', text: 'One line.' },
      { kind: 'bullets', items: ['a', 'b goes on'] },
    ])
  })

  it('makes rows of bullets that all open with a name, however the name is marked', () => {
    expect(parseSummary('- **[Layout](cs_a1)** ready\n- [**Stripe**](cs_b2): hourly\n- **Invoices** - on the 1st')).toEqual([
      {
        kind: 'rows',
        linked: true,
        rows: [
          { name: 'Layout', href: 'cs_a1', text: 'ready' },
          { name: 'Stripe', href: 'cs_b2', text: 'hourly' },
          { name: 'Invoices', href: null, text: 'on the 1st' },
        ],
      },
    ])
    expect(parseSummary('- **Layout** ready\n- no name')[0].kind).toBe('bullets')
  })

  it('puts bullets under their labels, and a paragraph after them on its own', () => {
    expect(parseSummary('### Done\n- a\n\n### Next\n- b\n\nThen this.')).toEqual([
      { kind: 'groups', groups: [{ label: 'Done', items: ['a'] }, { label: 'Next', items: ['b'] }] },
      { kind: 'text', text: 'Then this.' },
    ])
  })

  it('loses no words of text it does not know', () => {
    const odd = '> quoted\n\n1. first\n2. second\n\n| a | b |'
    const words = parseSummary(odd).map((b) => (b.kind === 'text' ? b.text : '')).join(' ')
    for (const w of ['quoted', 'first', 'second', '| a | b |']) expect(words).toContain(w)
  })
})

describe('inline', () => {
  it('reads marks inside marks, and gives the words alone', () => {
    expect(inline('see **[PR 4](res_x)** and `a*b`')).toEqual([
      { kind: 'text', text: 'see ' },
      { kind: 'bold', spans: [{ kind: 'link', href: 'res_x', spans: [{ kind: 'text', text: 'PR 4' }] }] },
      { kind: 'text', text: ' and ' },
      { kind: 'code', text: 'a*b' },
    ])
    expect(plain('see **[PR 4](res_x)** and `a*b`')).toBe('see PR 4 and a*b')
  })
})

describe('linked', () => {
  it('knows a thread, a result and an address, and opens nothing else', () => {
    expect(linked('cs_a1')).toEqual({ thread: 'cs_a1' })
    expect(linked('https://app.example/computer/work/t/cs_a1')).toEqual({ thread: 'cs_a1' })
    expect(linked('res_b2')).toEqual({ result: 'res_b2' })
    expect(linked('https://github.com/o/r/pull/4')).toEqual({ url: 'https://github.com/o/r/pull/4' })
    expect(linked('javascript:alert(1)')).toBeNull()
  })
})
