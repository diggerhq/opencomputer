// @vitest-environment happy-dom
// A bot's page (design 028 8.3) is drawn by the thread's pane, and is not to say or ask what only an ordinary thread does.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { computerQueryKey } from '@/managed-agents/computer-api'
import { memoryStorage } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../hooks'
import { demoHost } from '../host-demo'
import { createSurface, type Surface } from '../store/surface-store'
import { ThreadPane } from './ThreadPane'

const BOT = 'cs_demo0releases00'
// A thread under the bot: an ordinary one.
const WORK = 'cs_demo0relswork00'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let el: HTMLDivElement
let surface: Surface

async function draw(sid: string) {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queries.setQueryData(computerQueryKey, { github: { connected: false } })
  act(() => surface.openThread(sid))
  act(() =>
    root.render(
      <QueryClientProvider client={queries}>
        <TooltipProvider>
          <SurfaceContext value={surface}>
            <ThreadPane sid={sid} />
          </SurfaceContext>
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  )
  await act(() => vi.waitFor(() => expect(el.querySelector('[data-composer]')).not.toBeNull()))
}
const box = () => el.querySelector('[data-composer]')?.textContent
const card = () => el.querySelector('[data-connect-card]')

beforeEach(async () => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  surface = createSurface({ host: demoHost({ base: '/work', bots: true }), storage: memoryStorage() })
  await vi.waitFor(() => expect(surface.get().rows.session.has(BOT)).toBe(true))
})
afterEach(() => {
  act(() => root.unmount())
  surface.close()
  el.remove()
})

it('a bot’s box names the bot, and a thread’s says thread', async () => {
  await draw(BOT)
  expect(box()).toContain('Tell Releases…')
  await draw(WORK)
  expect(box()).toContain('Reply in this thread…')
})

it('GitHub is asked for in a thread, and not on a bot’s page or in what it did on its own', async () => {
  await draw(WORK)
  expect(card()).not.toBeNull()
  await draw(BOT)
  expect(card()).toBeNull()
  act(() => surface.openOwn())
  expect(el.querySelector('[data-slot="own"]')).not.toBeNull()
  expect(card()).toBeNull()
})
