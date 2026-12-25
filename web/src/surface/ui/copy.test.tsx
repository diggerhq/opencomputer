// @vitest-environment happy-dom
// What a selection in the conversation copies as.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copied } from './copy'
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

// The text node that holds `s`, and where in it.
function find(s: string): [Text, number] {
  const w = document.createTreeWalker(el, 4)
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const i = n.nodeValue!.indexOf(s)
    if (i >= 0) return [n as Text, i]
  }
  throw new Error(`no "${s}"`)
}
function take(from?: string, to?: string) {
  const r = document.createRange()
  r.selectNodeContents(el)
  if (from) r.setStart(...find(from))
  if (to) {
    const [n, i] = find(to)
    r.setEnd(n, i + to.length)
  }
  return copied(r, el)
}

const REPLY = `## What is slow

Two things, and **one** is *easy*. See [the log](https://example.com/log).

1. Install, in \`npm ci\`
2. Types
   - the web app
   - the worker
3. Tests

| Step    | Time |
| ------- | ---: |
| Install |  3 m |
| Tests   | 10 m |

\`\`\`sh
npm ci
npm test
\`\`\`

> It was fine
>
> last week`

describe('copied', () => {
  it('gives back the markdown a whole reply was written in', () => {
    draw(REPLY)
    expect(take()!.text).toBe(REPLY)
  })

  it('leaves this page’s classes and colours out of the rich text', () => {
    draw(REPLY)
    const { html } = take()!
    expect(html).not.toMatch(/class="(?!language-)|data-|<div class/)
    expect(html).toContain('<strong>one</strong>')
    expect(html).toContain('<a href="https://example.com/log">the log</a>')
  })

  it('is only the text inside one paragraph, code span or block', () => {
    draw(REPLY)
    expect(take('things', 'easy')!.text).toBe('things, and one is easy')
    expect(take('npm ci', 'npm ci')!.text).toBe('npm ci')
    expect(take('What is', 'slow')!.text).toBe('What is slow')
    expect(take('npm ci\n', 'npm test')!.text).toBe('npm ci\nnpm test')
  })

  it('keeps the numbers of the items taken', () => {
    draw(REPLY)
    expect(take('Types', 'Tests')!.text).toBe('2. Types\n   - the web app\n   - the worker\n3. Tests')
  })

  it('takes the cells of one row for a spreadsheet', () => {
    draw(REPLY)
    expect(take('Install', '3 m')!.text).not.toContain('undefined')
    draw('| a | b |\n| - | - |\n| one | two |\n| three | four |')
    expect(take('one', 'two')!.text).toBe('one\ttwo')
    expect(take('one', 'four')!.text).toBe('| one   | two  |\n| ----- | ---- |\n| three | four |')
  })

  it('leaves out buttons and clocks', () => {
    act(() =>
      root.render(
        <div>
          <button>Worked for 3m</button>
          <div data-nocopy="">Today</div>
          <p>One.</p>
          <p>Two.</p>
        </div>,
      ),
    )
    expect(take()!.text).toBe('One.\n\nTwo.')
  })

  it('writes a pull request chip as its link', () => {
    act(() =>
      root.render(
        <div>
          <p>
            Opened{' '}
            <span data-pull-link data-href="https://github.com/o/r/pull/7" data-title="Fix it #7">
              <button>Fix it</button>
            </span>
            .
          </p>
          <p>Next.</p>
        </div>,
      ),
    )
    expect(take()!.text).toBe('Opened [Fix it #7](https://github.com/o/r/pull/7).\n\nNext.')
  })
})
