// @vitest-environment happy-dom
// A person's Slack file on a message (design 022 5.3): a link to it in Slack
// until the store's row is readable, read by refetch, then the file itself; a
// file whose turn the agent let pass never gets a row and stays a link.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attachment } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../hooks'
import type { Surface } from '../store/surface-store'
import { MessageAttachments, SessionScope } from './Attachments'

const URL_ = 'https://acme.slack.com/files/U1/F1/photo.png'
const photo = { id: 'at_photo', name: 'photo.png', mimetype: 'image/png', bytes: 2048, external: { surfaceId: 'sf_0000000000000001', url: URL_ } }

let root: Root
let el: HTMLDivElement
let rows: (Attachment | null)[]
const surface = {
  attachment: vi.fn(() => Promise.resolve(rows.shift() ?? null)),
  attachmentBlob: vi.fn(() => undefined),
  openExternal: vi.fn(),
  client: { attachmentUrl: vi.fn((sid: string, id: string) => Promise.resolve(`https://store.test/${sid}/${id}`)) },
  host: { platform: 'web' },
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-24T10:00:01Z') })
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  surface.attachment.mockClear()
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  vi.useRealTimers()
})

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

describe("a person's Slack file", () => {

  it('opens only an https page: another scheme is a name, not a link', async () => {
    rows = []
    const odd = { ...photo, id: 'at_odd', external: { ...photo.external, url: 'javascript:alert(1)' } }
    act(() =>
      root.render(
        <SurfaceContext.Provider value={surface as unknown as Surface}>
          <SessionScope sid="cs_10">
            <MessageAttachments attachments={[odd]} sending={false} at="2026-12-24T10:00:00Z" />
          </SessionScope>
        </SurfaceContext.Provider>,
      ),
    )
    await tick(0)
    expect(el.querySelector('a')).toBeNull()
    expect(el.querySelector('[data-slot="slack-file"]')!.textContent).toContain('photo.png')
  })
})
