// @vitest-environment node
// A phone's width is one number (work 195): the classes' variants, the page's first paint and the
// script must not disagree at it, or a window that wide is half of each layout.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PHONE, PHONE_TOUCH } from './use-phone'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const css = read('../../index.css')

describe("a phone's width", () => {
  it('is the one of `phone:` and `wide:`', () => {
    expect(css).toContain(`@custom-variant phone (@media ${PHONE});`)
    expect(css).toContain(`@custom-variant wide (@media not all and ${PHONE});`)
  })

  it('is the one of every other rule near it in the styles', () => {
    const near = [...css.matchAll(/\((?:max|min)-width: *(\d+)px\)/g)].filter(([, px]) => Math.abs(+px - 700) < 20).map(([query]) => query)
    expect(new Set(near)).toEqual(new Set([PHONE]))
  })

  it("is the one of the page's first paint", () => {
    expect(read('../../../index.html')).toContain(PHONE_TOUCH)
  })
})
