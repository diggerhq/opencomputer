import { describe, expect, it } from 'vitest'
import { fold, plain, rank, spansOf, wordsOf } from './find-text'

const found = (text: string, q: string) => spansOf(text, wordsOf(q)).map(([a, b]) => text.slice(a, b))

describe('rank', () => {
  it('puts the name, its beginning, its words, then anywhere in it', () => {
    const of = (name: string, also?: string) => rank(wordsOf('billing'), name, also)
    expect([of('Billing'), of('Billing page'), of('Fix (billing)'), of('Rebilling'), of('Invoices', 'Billing'), of('Invoices')]).toEqual([0, 1, 2, 3, 4, null])
  })
  it('ignores case and accents in any script', () => {
    expect(rank(wordsOf('биллинг'), 'Биллинг')).toBe(0)
    expect(rank(wordsOf('ecole'), 'École')).toBe(0)
  })
})

describe('spansOf', () => {
  it('marks the text as written, whatever folding did to its length', () => {
    expect(found('The École and the e\u0301cole', 'ecole')).toEqual(['École', 'e\u0301cole'])
    expect(found('🎉 İstanbul plan', 'istanbul PLAN')).toEqual(['İstanbul', 'plan'])
  })
  it('joins words that overlap, and reads no pattern into them', () => {
    expect(found('rebilling', 'bill billing')).toEqual(['billing'])
    expect(found('a.b a+b', 'a+b')).toEqual(['a+b'])
  })
  it('finds a phrase over a line break', () => {
    expect(spansOf('the\ncache', [fold('the cache')])).toEqual([[0, 9]])
  })
})

it('plain leaves the words a message shows', () => {
  expect(plain('## Plan\n- **Key** the [cache](https://x.y)\n1. `npm ci`\n```sh\nls\n```')).toBe('Plan\nKey the cache\nnpm ci\n\nls\n')
})
