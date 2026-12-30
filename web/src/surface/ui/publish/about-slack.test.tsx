// @vitest-environment happy-dom
// An admin takes a teammate's bot out of Slack from its About; nobody else is offered it.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotCard } from '@opencomputer/sdk/computer'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SurfaceContext } from '../../hooks'
import type { Surface } from '../../store/surface-store'
import { BotAbout } from './BotAbout'

const CARD: BotCard = {
  id: 'cs_dana',
  name: 'Releases',
  summary: null,
  state: 'published',
  maker: { id: 'usr_dana', name: 'Dana Okafor' },
  canUse: [],
  notice: 'Dana can read this chat.',
  slack: { team: { id: 'T1', name: 'Acme' }, url: 'https://slack.com/app' },
  createdAt: '2026-12-01T00:00:00Z',
  endedAt: null,
}
const people = vi.fn()
const remove = vi.fn()
const readCard = vi.fn<() => Promise<BotCard>>()
const surface = {
  host: { platform: 'web', people },
  linkOf: () => null,
  bots: { slack: { remove } },
  openExternal: vi.fn(),
  openThread: vi.fn(),
}

let root: Root
const Page = () => {
  const { data } = useQuery({
    queryKey: ['surface', 'bot-card', CARD.id],
    queryFn: readCard,
    initialData: CARD,
    staleTime: Infinity,
  })
  return <BotAbout card={data} name="Releases" maker="Dana Okafor" />
}
const settle = () =>
  act(async () => {
    await new Promise((done) => setTimeout(done, 30))
  })
const open = async (admin: boolean) => {
  people.mockResolvedValue({ org: 'Acme', admin, members: [] })
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SurfaceContext.Provider value={surface as unknown as Surface}>
          <TooltipProvider>
            <Page />
          </TooltipProvider>
        </SurfaceContext.Provider>
      </QueryClientProvider>,
    ),
  )
  await settle()
}
const more = () =>
  document.querySelector<HTMLElement>('[aria-label="More about its Slack app"]')
const takeOut = async () => {
  act(() => {
    more()!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    )
    more()!.click()
  })
  await settle()
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((x) => x.textContent?.includes('Remove from Slack'))!
  act(() => item.click())
  await settle()
  expect(said()).toContain('Remove Releases from Slack?')
  expect(remove).not.toHaveBeenCalled()
  const yes = [...document.querySelectorAll('button')].find(
    (b) => b.textContent === 'Remove',
  )!
  act(() => yes.click())
  await settle()
  expect(remove).toHaveBeenCalledWith('cs_dana')
}
const said = () => document.body.textContent ?? ''

beforeEach(() => {
  vi.resetAllMocks()
  readCard.mockResolvedValue(CARD)
  document.body.append(document.createElement('div'))
  root = createRoot(document.body.firstElementChild!)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
})

it('offers it to an admin only', async () => {
  await open(false)
  expect(said()).toContain('In Acme’s Slack')
  expect(more()).toBeNull()
})

it('asks first, then the row goes', async () => {
  await open(true)
  remove.mockResolvedValue(null)
  await takeOut()
  expect(said()).not.toContain('In Acme’s Slack')
})

it('says whose the app is when Slack kept it', async () => {
  await open(true)
  remove.mockResolvedValue({
    app: { id: 'A1', name: 'Releases' },
    message: 'It is yours to delete.',
  })
  await takeOut()
  expect(said()).toContain('Dana Okafor can, at api.slack.com/apps.')
  expect(said()).not.toContain('yours to delete')
})

it('keeps the row when nobody knows whether it went', async () => {
  await open(true)
  remove.mockRejectedValue(new Error('network'))
  await takeOut()
  expect(said()).toContain('In Acme’s Slack')
  expect(said()).toContain('we don’t know whether it was removed')
})

it('drops the doubt once the card is read without it', async () => {
  await open(true)
  remove.mockRejectedValue(new Error('network'))
  readCard.mockResolvedValue({ ...CARD, slack: null })
  await takeOut()
  expect(said()).not.toContain('In Acme’s Slack')
  expect(said()).not.toContain('we don’t know')
})
