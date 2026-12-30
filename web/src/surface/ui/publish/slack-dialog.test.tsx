// @vitest-environment happy-dom
// Add to Slack from one moment to the next: what is focused, what is asked again, what is said.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotSlack } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../../hooks'
import type { Surface } from '../../store/surface-store'
import { AddToSlack } from './AddToSlack'
import { useBotSlack } from './use-bot-slack'

const slack = { get: vi.fn(), add: vi.fn(), remove: vi.fn() }
const surface = { bots: { slack }, openExternal: vi.fn() }
const onClose = vi.fn()
const LINK = 'https://slack.com/oauth'

let root: Root
const Dialog = () => (
  <AddToSlack
    name="Releases"
    org={{ name: 'Acme', slack: 'Acme' }}
    app={useBotSlack('cs_pub')}
    onClose={onClose}
  />
)
const settle = (ms = 20) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
const open = async (at: BotSlack) => {
  slack.get.mockResolvedValue(at)
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SurfaceContext.Provider value={surface as unknown as Surface}>
          <Dialog />
        </SurfaceContext.Provider>
      </QueryClientProvider>,
    ),
  )
  await settle()
}
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) =>
    b.textContent?.trim().startsWith(text),
  )!
const press = async (text: string) => {
  act(() => button(text).click())
  await settle()
}
const type = (text: string) =>
  act(() => {
    const field = document.querySelector('input')!
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
const said = () => document.body.textContent ?? ''

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  document.body.append(document.createElement('div'))
  root = createRoot(document.body.firstElementChild!)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.useRealTimers()
})

it('goes from the token to Allow with Allow focused', async () => {
  await open({ state: 'none' })
  const allow: BotSlack = { state: 'awaiting_consent', installUrl: LINK }
  slack.add.mockResolvedValue(allow)
  slack.get.mockResolvedValue(allow)
  type('xoxe.xoxp-1-abc')
  await press('Continue')
  expect(document.activeElement).toBe(button('Allow'))
})

it('asks again after Allow, and no more after Later', async () => {
  await open({ state: 'awaiting_consent', installUrl: LINK })
  await press('Allow')
  expect(said()).toContain('Waiting for Slack')
  const asked = slack.get.mock.calls.length
  await settle(3_100)
  expect(slack.get.mock.calls.length).toBeGreaterThan(asked)
  await press('Later')
  expect(onClose).toHaveBeenCalled()
  expect(said()).not.toContain('Waiting for Slack')
  const since = slack.get.mock.calls.length
  await settle(30_000)
  expect(slack.get.mock.calls.length).toBe(since)
})

it('stops asking by itself when Slack never answers', async () => {
  await open({ state: 'awaiting_consent', installUrl: LINK })
  await press('Allow')
  await settle(5 * 60_000 + 100)
  expect(said()).not.toContain('Waiting for Slack')
  const since = slack.get.mock.calls.length
  await settle(30_000)
  expect(slack.get.mock.calls.length).toBe(since)
})

it('says why the last try failed when it is opened again', async () => {
  await open({
    state: 'failed',
    failure: { code: 'app_limit_reached', message: 'Ten apps already.' },
  })
  expect(said()).toContain('Ten apps already.')
})

it('keeps Continue off for the token Slack refused, until it is changed', async () => {
  await open({ state: 'none' })
  const failed: BotSlack = {
    state: 'failed',
    failure: { code: 'token_expired', message: 'Expired.' },
  }
  slack.add.mockResolvedValue(failed)
  slack.get.mockResolvedValue(failed)
  type('xoxe.xoxp-1-abc')
  await press('Continue')
  expect(said()).toContain('Expired.')
  expect(button('Continue').disabled).toBe(true)
  type('xoxe.xoxp-1-abd')
  expect(button('Continue').disabled).toBe(false)
})

it('starts again once, and can be left, where it is not known what was made', async () => {
  await open({ state: 'unknown' })
  slack.remove.mockReturnValue(new Promise(() => {}))
  await press('Start again')
  await press('Start again')
  expect(slack.remove).toHaveBeenCalledTimes(1)
  await press('Later')
  expect(onClose).toHaveBeenCalled()
})
