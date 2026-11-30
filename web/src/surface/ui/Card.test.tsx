// @vitest-environment happy-dom
// A card drawn from its `card.posted`: every component of the catalog, `$state`
// resolved, and the fallback text where the app cannot draw it.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { Card } from '@opencomputer/sdk/computer'
import { CardBlock } from './Card'
import { drawable } from './card-spec'

const SPEC = {
  root: 'c',
  state: { env: 'prod' },
  elements: {
    c: {
      type: 'Card',
      props: { title: 'Deploys', subtitle: 'last 24 h' },
      children: ['f', 's', 'd', 'a'],
    },
    f: { type: 'Fields', props: {}, children: ['f1', 'f2'] },
    f1: {
      type: 'Field',
      props: { label: 'Env', value: { $state: '/env' } },
      children: [],
    },
    f2: { type: 'Field', props: { label: 'Deploys', value: 12 }, children: [] },
    s: { type: 'Section', props: {}, children: ['t', 'x', 'p', 'b', 'i'] },
    t: {
      type: 'Table',
      props: {
        headers: ['svc', 'p95'],
        rows: [['api', '120ms']],
        align: ['left', 'right'],
      },
      children: [],
    },
    x: {
      type: 'Text',
      props: { content: 'All **green**.', style: 'muted' },
      children: [],
    },
    p: {
      type: 'Chart',
      props: {
        title: 'By region',
        chart: {
          type: 'pie',
          segments: [
            { label: 'eu', value: 3 },
            { label: 'us', value: 9 },
          ],
        },
      },
      children: [],
    },
    b: {
      type: 'Chart',
      props: {
        title: 'Per day',
        chart: {
          type: 'line',
          categories: ['Mon', 'Tue'],
          series: [{ name: 'ok', values: [4, 8] }],
        },
      },
      children: [],
    },
    i: {
      type: 'Image',
      props: { url: 'https://example.com/a.png', alt: 'graph' },
      children: [],
    },
    d: { type: 'Divider', props: {}, children: [] },
    a: { type: 'Actions', props: {}, children: ['l', 'bad'] },
    l: {
      type: 'LinkButton',
      props: { label: 'Open', url: 'https://example.com' },
      children: [],
    },
    bad: {
      type: 'LinkButton',
      props: { label: 'Run', url: 'javascript:alert(1)' },
      children: [],
    },
  },
}
const card = (over: Partial<Card> = {}): Card => ({
  id: 'cd_1',
  catalog: '2026-11-30',
  spec: SPEC,
  fallback: 'Deploys (as text)',
  callId: 'tu_1',
  subagentId: null,
  ...over,
})

let root: Root
let el: HTMLDivElement
const draw = (c: Card, run: string | null = null) => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  act(() => root.render(<CardBlock card={c} run={run} />))
}
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

describe('CardBlock', () => {
  it('draws every component of the catalog', () => {
    draw(card())
    const text = el.textContent ?? ''
    for (const s of [
      'Deploys',
      'last 24 h',
      'Env',
      'prod',
      '12',
      'svc',
      '120ms',
      'All',
      'green',
      'By region',
      'Per day',
      'Mon',
    ])
      expect(text).toContain(s)
    expect(el.querySelectorAll('table tr')).toHaveLength(2)
    expect(el.querySelectorAll('svg')).toHaveLength(2)
    expect(el.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.com/a.png',
    )
    expect(el.querySelector('hr')).not.toBeNull()
    expect(
      [...el.querySelectorAll('a')].map((a) => a.getAttribute('href')),
    ).toEqual(['https://example.com'])
    expect(text).not.toContain('Deploys (as text)')
  })

  it("names the subagent's run a card came from", () => {
    draw(card({ subagentId: 'sa_1' }), 'check deploys')
    expect(el.textContent).toContain('From check deploys')
  })

  it('shows the fallback for a catalog it does not know', () => {
    draw(card({ catalog: '2099-01-01' }))
    expect(el.textContent).toBe('Deploys (as text)')
  })

  it('shows the fallback for a component it does not know', () => {
    const spec = {
      root: 'c',
      elements: {
        c: { type: 'Card', props: {}, children: ['b'] },
        b: { type: 'Button', props: { label: 'Go' }, children: [] },
      },
    }
    expect(drawable({ catalog: '2026-11-30', spec })).toBeNull()
    draw(card({ spec }))
    expect(el.textContent).toBe('Deploys (as text)')
  })

  it.each([
    [
      'a Table row that is not an array',
      { type: 'Table', props: { headers: ['a'], rows: ['x'] } },
    ],
    [
      'a pie Chart without segments',
      { type: 'Chart', props: { title: 'Mix', chart: { type: 'pie' } } },
    ],
  ])('shows the fallback for %s', (_, bad) => {
    const spec = {
      root: 'c',
      elements: {
        c: { type: 'Card', props: { title: 'Deploys' }, children: ['b'] },
        b: { ...bad, children: [] },
      },
    }
    draw(card({ spec }))
    expect(el.textContent).toBe('Deploys (as text)')
  })

  // The renderer follows every reference: drawn, these would never end.
  it.each([
    [
      'an element that contains itself',
      { c: { type: 'Card', props: { title: 'T' }, children: ['c'] } },
    ],
    [
      'a cycle through a Section',
      {
        c: { type: 'Card', props: { title: 'T' }, children: ['s'] },
        s: { type: 'Section', props: {}, children: ['c'] },
      },
    ],
    [
      'a child shared by two parents',
      {
        c: { type: 'Card', props: { title: 'T' }, children: ['s', 's'] },
        s: { type: 'Section', props: {}, children: [] },
      },
    ],
  ])('shows the fallback for %s', (_, elements) => {
    const spec = { root: 'c', elements }
    expect(drawable({ catalog: '2026-11-30', spec })).toBeNull()
    draw(card({ spec }))
    expect(el.textContent).toBe('Deploys (as text)')
  })

  it('ignores elements the root does not reach, as Slack does', () => {
    const spec = {
      root: 'c',
      elements: {
        c: { type: 'Card', props: { title: 'Deploys' }, children: [] },
        stray: { type: 'Button', props: { label: 'Go' }, children: [] },
      },
    }
    expect(drawable({ catalog: '2026-11-30', spec })).toBe(spec)
  })
})
