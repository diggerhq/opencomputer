// @vitest-environment happy-dom
// Work 194: a passage found in a drawn message by its words, and a selection named by them.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findPassage, passageIn } from './find-passage'
import { Rich } from './Rich'

let el: HTMLDivElement
let root: Root
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})
const draw = (text: string) => act(() => root.render(<Rich text={text} size="reading" />))

// The nth `s` within one text node.
function select(s: string, nth = 0): Range {
  const w = document.createTreeWalker(el, 4)
  for (let n = w.nextNode(); n; n = w.nextNode())
    for (let i = n.nodeValue!.indexOf(s); i >= 0; i = n.nodeValue!.indexOf(s, i + 1))
      if (nth-- === 0) {
        const r = document.createRange()
        r.setStart(n, i)
        r.setEnd(n, i + s.length)
        return r
      }
  throw new Error(`no "${s}"`)
}

describe('findPassage', () => {
  it('finds words across marks and blocks', () => {
    draw('Quit **it** and\nopen it.\n\n- one\n- two')
    expect(findPassage(el, 'it and open')?.toString().replace(/\s+/g, ' ')).toBe('it and open')
    const r = findPassage(el, 'open it. one two')
    expect(r?.startContainer.nodeValue).toContain('open')
    expect(r?.endContainer.nodeValue).toBe('two')
  })
  it('finds a long passage by its ends, and nothing that is not there', () => {
    draw('alpha beta gamma delta')
    expect(findPassage(el, 'alpha…gamma')?.toString()).toBe('alpha beta gamma')
    expect(findPassage(el, 'gamma…alpha')).toBeNull()
    expect(findPassage(el, 'epsilon')).toBeNull()
  })
})

describe('passageIn', () => {
  it('names a selection so that its name finds it', () => {
    draw('Quit **it** and open it again.')
    const p = passageIn(el, select('open it'))!
    expect(p.q).toBe('open it')
    expect(findPassage(el, p.q)?.toString()).toBe('open it')
  })
  it('names words said twice with the ones before them', () => {
    draw('Run the tests. Then push. Run the tests again.')
    const p = passageIn(el, select('Run the tests', 1))!
    expect(p.range.toString()).toBe('Run the tests')
    expect(p.q).toBe('push. Run the tests')
  })
  it('is null for a selection of none of its words', () => {
    draw('One')
    const r = document.createRange()
    r.setStart(document.body, document.body.childNodes.length)
    expect(passageIn(el, r)).toBeNull()
  })
})
