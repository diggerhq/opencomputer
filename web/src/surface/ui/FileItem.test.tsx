// @vitest-environment happy-dom
// A file the agent sent (design 022 5.1): a placeholder until the store's row
// is attached, read again by refetch, then the image from its signed URL.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attachment, AttachmentShared } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../hooks'
import type { Surface } from '../store/surface-store'
import { SessionScope } from './Attachments'
import { FileItem } from './FileItem'
import { REFETCH_MS } from './file-state'

const file: AttachmentShared = {
  attachment: { id: 'at_chart', name: 'chart.png', mimetype: 'image/png', bytes: 2048, external: null },
  caption: 'The **chart**.',
  title: null,
  alt: 'a bar chart',
  callId: 'c9',
  subagentId: null,
}

let root: Root
let el: HTMLDivElement
let rows: (Attachment | null)[]
const surface = {
  attachment: vi.fn(() => Promise.resolve(rows.shift() ?? null)),
  attachmentBlob: vi.fn(() => undefined),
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
const draw = (at: string) =>
  act(() =>
    root.render(
      <SurfaceContext.Provider value={surface as unknown as Surface}>
        <SessionScope sid="cs_7">
          <FileItem file={file} run={null} at={at} />
        </SessionScope>
      </SurfaceContext.Provider>,
    ),
  )

describe('FileItem', () => {
  it('is a placeholder while the row is missing or uploading, then the image once attached', async () => {
    rows = [null, { state: 'uploading' } as Attachment, { state: 'attached' } as Attachment]
    draw('2026-12-24T10:00:00Z')
    await tick(0)
    const item = () => el.querySelector('[data-slot="file-item"]')!
    expect(item().getAttribute('data-state')).toBe('placeholder')
    expect(item().textContent).toContain('chart.png')
    expect(item().textContent).toContain('The chart.')
    await tick(REFETCH_MS)
    expect(item().getAttribute('data-state')).toBe('placeholder')
    await tick(REFETCH_MS)
    expect(item().getAttribute('data-state')).toBe('shown')
    const img = el.querySelector('img')!
    expect(img.getAttribute('src')).toBe('https://store.test/cs_7/at_chart')
    expect(img.getAttribute('alt')).toBe('a bar chart')
    // Settled: no more reads.
    await tick(REFETCH_MS * 3)
    expect(surface.attachment).toHaveBeenCalledTimes(3)
  })

  it('says why a failed file was not stored', async () => {
    rows = [{ state: 'failed', note: "this session's 5 GiB is used" } as Attachment]
    draw('2026-12-24T10:00:00Z')
    await tick(0)
    expect(el.textContent).toContain("Not stored · this session's 5 GiB is used")
  })

  it('is "not available" when it is still not stored ten minutes after it was sent', async () => {
    rows = []
    draw('2026-12-24T09:50:05Z')
    await tick(0)
    expect(el.textContent).not.toContain('Not available')
    await tick(REFETCH_MS * 2)
    expect(el.textContent).toContain('Not available')
    const reads = surface.attachment.mock.calls.length
    await tick(REFETCH_MS * 3)
    expect(surface.attachment).toHaveBeenCalledTimes(reads)
  })
})
