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
import { EXTERNAL_WATCH_MS } from './use-row'
import { PLACEHOLDER_MS, REFETCH_MS, SLOW_REFETCH_MS } from './file-state'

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
// Each test its own session: a settled row is kept for the page's life.
const draw = (at: string, sid: string) =>
  act(() =>
    root.render(
      <SurfaceContext.Provider value={surface as unknown as Surface}>
        <SessionScope sid={sid}>
          <MessageAttachments attachments={[photo]} sending={false} at={at} />
        </SessionScope>
      </SurfaceContext.Provider>,
    ),
  )

describe("a person's Slack file", () => {
  it('links to Slack while the row is missing or uploading, then shows the image once attached', async () => {
    rows = [null, { state: 'uploading' } as Attachment, { state: 'attached' } as Attachment]
    draw('2026-12-24T10:00:00Z', 'cs_7')
    await tick(0)
    const link = () => el.querySelector<HTMLAnchorElement>('[data-slot="slack-file"]')
    expect(link()!.getAttribute('href')).toBe(URL_)
    expect(link()!.textContent).toContain('photo.png')
    await tick(REFETCH_MS)
    expect(link()).not.toBeNull()
    await tick(REFETCH_MS)
    expect(link()).toBeNull()
    expect(el.querySelector('img')!.getAttribute('src')).toBe('https://store.test/cs_7/at_photo')
    await tick(REFETCH_MS * 3)
    expect(surface.attachment).toHaveBeenCalledTimes(3)
  })

  it('stays a link when no row ever comes (a turn the agent let pass), and one older than the hour is read once', async () => {
    rows = []
    draw(new Date(Date.now() - EXTERNAL_WATCH_MS - 1000).toISOString(), 'cs_8')
    await tick(0)
    await tick(REFETCH_MS * 3)
    expect(el.querySelector('[data-slot="slack-file"]')!.getAttribute('href')).toBe(URL_)
    await tick(SLOW_REFETCH_MS * 3)
    expect(surface.attachment).toHaveBeenCalledTimes(1)
  })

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

  it('shows a copy that lands after the first ten minutes (a long turn), by the slow re-read', async () => {
    rows = [null, { state: 'attached' } as Attachment]
    draw(new Date(Date.now() - PLACEHOLDER_MS - 5 * 60_000).toISOString(), 'cs_11')
    await tick(0)
    expect(el.querySelector('[data-slot="slack-file"]')).not.toBeNull()
    await tick(SLOW_REFETCH_MS)
    expect(el.querySelector('[data-slot="slack-file"]')).toBeNull()
    expect(el.querySelector('img')).not.toBeNull()
  })

  it('stays a link when its copy failed', async () => {
    rows = [{ state: 'failed', note: 'not copied from Slack: 404' } as Attachment]
    draw('2026-12-24T10:00:00Z', 'cs_9')
    await tick(0)
    expect(el.querySelector('[data-slot="slack-file"]')).not.toBeNull()
  })
})
