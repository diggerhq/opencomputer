// @vitest-environment happy-dom
// What is asked on a bot's own thread is answered above the box of its page, which shows the reader's chat.

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { NeedRow } from '@opencomputer/sdk/computer'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SurfaceContext } from '../../hooks'
import { nextStep } from '../../store/next-step'
import { emptyRows } from '../../store/rows'
import type { Surface } from '../../store/surface-store'
import type { ThreadView } from '../../store/views'
import { Tray } from '../Tray'

const need = (id: string, sessionId: string, more = {}) =>
  ({ id, sessionId, what: `${id}?`, options: null, ...more }) as NeedRow
const chat = {
  id: 'cs_chat',
  needs: [need('nd_chat', 'cs_chat')],
  proposals: [],
  results: [],
  session: { id: 'cs_chat', owner: { id: 'usr_me' }, inbox: [] },
} as unknown as ThreadView
const ofBot = {
  needs: [
    need('nd_access', 'cs_bot', { proposal: {} }),
    need('nd_bot', 'cs_bot'),
  ],
  proposals: [],
}

it('turns between the chat’s question and the bot’s, and dismisses each on its own thread', () => {
  const step = nextStep(chat, 'nd_bot', [], ofBot)
  expect(step).toMatchObject({
    need: { id: 'nd_bot' },
    at: 1,
    of: 2,
    next: 'nd_chat',
  })
  const state = {
    rows: emptyRows(),
    me: 'usr_me',
    summaryFolded: {},
    convos: {},
    pending: [],
    unmerged: {},
  }
  const dismissStep = vi.fn()
  const surface = {
    dismissStep,
    store: {
      getState: () => state,
      getInitialState: () => state,
      subscribe: () => () => {},
    },
  } as unknown as Surface
  const onTurn = vi.fn()
  const el = document.createElement('div')
  act(() =>
    createRoot(el).render(
      <SurfaceContext.Provider value={surface}>
        <TooltipProvider>
          <Tray thread={chat} step={step} onTurn={onTurn} />
        </TooltipProvider>
      </SurfaceContext.Provider>,
    ),
  )
  const press = (label: string) =>
    act(() =>
      el.querySelector<HTMLElement>(`[aria-label^="${label}"]`)!.click(),
    )
  press('Question 2 of 2')
  expect(onTurn).toHaveBeenCalledWith('nd_chat')
  press('Dismiss question')
  expect(dismissStep).toHaveBeenCalledWith('cs_bot', { needId: 'nd_bot' })
})
