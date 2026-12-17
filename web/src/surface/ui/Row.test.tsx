// @vitest-environment happy-dom
// The row primitive (work 171 §3.3, item 8): a row opens on a click, Enter or
// Space; what sits inside it and takes a click of its own does not open it;
// selection, the mark, the right edge, the actions and the line under are
// slots, and it reads nothing but its props.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GROUP } from './pane-classes'
import { Row, RowGroup } from './Row'
import { own } from './row-own'

let root: Root
let el: HTMLDivElement

beforeEach(() => {
  ;(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

function draw(selected: boolean) {
  const onOpen = vi.fn()
  const onChip = vi.fn()
  const onAct = vi.fn()
  const onAnswer = vi.fn()
  act(() => {
    root.render(
      <RowGroup data-work>
        <Row
          selected={selected}
          onOpen={onOpen}
          data-row="w1"
          mark={<i data-mark />}
          edge={
            <span data-chip role="button" tabIndex={-1} {...own(onChip)}>
              #47
            </span>
          }
          actions={
            <button data-act onClick={onAct}>
              Done
            </button>
          }
          below={
            <button data-answer {...own(onAnswer)}>
              Allow
            </button>
          }
        >
          <span data-title>Fix the slow query</span>
        </Row>
        <Row selected={false} onOpen={() => {}}>
          <span>Another</span>
        </Row>
      </RowGroup>,
    )
  })
  return { onOpen, onChip, onAct, onAnswer }
}

const row = () => el.querySelector<HTMLElement>('[data-row=w1]')!
const click = (q: string) =>
  act(() => {
    el.querySelector(q)!.dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    )
  })
const key = (q: string, k: string) =>
  act(() => {
    el.querySelector(q)!.dispatchEvent(
      new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }),
    )
  })

describe('Row', () => {
  it('sits in a group, with its slots in order', () => {
    draw(false)
    const group = el.querySelector<HTMLElement>('[data-work]')!
    for (const c of GROUP.split(' ')) expect(group.className).toContain(c)
    expect(group.children).toHaveLength(2)
    expect(row().getAttribute('role')).toBe('button')
    expect(row().tabIndex).toBe(0)
    const line = row().firstElementChild!
    expect(
      [...line.children].map((c) =>
        c.hasAttribute('data-title')
          ? 'title'
          : c.hasAttribute('data-chip')
            ? 'edge'
            : c.hasAttribute('data-row-actions')
              ? 'actions'
              : c.querySelector('[data-mark]')
                ? 'mark'
                : '?',
      ),
    ).toEqual(['mark', 'title', 'edge', 'actions'])
    // What it grows by is under the line.
    expect(row().lastElementChild?.hasAttribute('data-answer')).toBe(true)
    // A row without a mark keeps the mark's place, so titles line up.
    const bare = group.children[1].firstElementChild!
    expect(bare.children).toHaveLength(2)
    expect(bare.firstElementChild?.childElementCount).toBe(0)
  })

  it('shows which row is selected', () => {
    draw(true)
    expect(row().className).toContain('bg-row-selected')
    expect(row().dataset.selected).toBe('true')
    act(() => root.unmount())
    root = createRoot(el)
    draw(false)
    expect(row().className).not.toContain('bg-row-selected')
    expect(row().dataset.selected).toBeUndefined()
  })

  it('opens on a click, Enter or Space', () => {
    const { onOpen } = draw(false)
    click('[data-title]')
    key('[data-row=w1]', 'Enter')
    key('[data-row=w1]', ' ')
    key('[data-row=w1]', 'a')
    expect(onOpen).toHaveBeenCalledTimes(3)
  })

  it('leaves a click or Enter inside it to what was clicked', () => {
    const { onOpen, onChip, onAct, onAnswer } = draw(false)
    click('[data-chip]')
    key('[data-chip]', 'Enter')
    expect(onChip).toHaveBeenCalledTimes(2)
    click('[data-answer]')
    expect(onAnswer).toHaveBeenCalledOnce()
    click('[data-act]')
    key('[data-act]', 'Enter')
    expect(onAct).toHaveBeenCalledOnce()
    expect(onOpen).not.toHaveBeenCalled()
  })
})
