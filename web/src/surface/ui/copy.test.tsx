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
})
