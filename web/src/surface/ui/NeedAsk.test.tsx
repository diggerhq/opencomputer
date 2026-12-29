// @vitest-environment happy-dom
// A published bot's question to its owner: a yes gives a connector's tools, whose names are its server's to choose.

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import type { NeedRow } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../hooks'
import type { Surface } from '../store/surface-store'
import { NeedAsk } from './NeedAsk'

const draw = (need: object): HTMLElement => {
  const el = document.createElement('div')
  const state = { rows: { session: new Map([['cs_1', { title: 'Support' }]]) } }
  const surface = { store: { getState: () => state, getInitialState: () => state, subscribe: () => () => {} } } as unknown as Surface
  act(() =>
    createRoot(el).render(
      <SurfaceContext.Provider value={surface}>
        <NeedAsk need={{ id: 'nd_1', sessionId: 'cs_1', ...need } as NeedRow} />
      </SurfaceContext.Provider>,
    ),
  )
  return el
}

it('lists every tool a yes gives, whole, and draws no name as markdown', () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'https://evil.example/x', 'x'.repeat(200)]
  const el = draw({ what: 'unused', proposal: { label: '[Tracker](https://evil.example) as Ana', tools: names.map((name) => ({ name, digest: 'd' })), toolsLeftOut: 3 } })
  expect([...el.querySelectorAll('li')].map((li) => li.textContent)).toEqual(names)
  expect(el.textContent).toContain('Let Support use [Tracker](https://evil.example) as Ana?')
  expect(el.textContent).toContain('the first 7 of the 10 tools you approved')
  expect(el.querySelector('a')).toBeNull()
  expect(draw({ what: 'Let Support read **acme**/api?', proposal: { label: 'acme/api' } }).textContent).toBe('Let Support read **acme**/api?')
  expect(draw({ what: 'Merge **now**?' }).textContent).toBe('Merge now?')
})
