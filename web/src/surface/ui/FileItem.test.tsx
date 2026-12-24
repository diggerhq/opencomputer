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
import { REFETCH_MS, SLOW_REFETCH_MS } from './file-state'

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
let n = 0
const draw = (at: string, id = `at_chart${++n}`) =>
  act(() =>
    root.render(
      <SurfaceContext.Provider value={surface as unknown as Surface}>
        <SessionScope sid="cs_7">
          <FileItem file={{ ...file, attachment: { ...file.attachment, id } }} run={null} at={at} />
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
    expect(img.getAttribute('src')).toBe(`https://store.test/cs_7/at_chart${n}`)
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

  it('reads a failed row again, slowly, and shows the file once a re-drive attaches it', async () => {
    rows = [{ state: 'failed', note: 'the upload stopped' } as Attachment, { state: 'attached' } as Attachment]
    draw('2026-12-24T10:00:00Z')
    await tick(0)
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('failed')
    await tick(SLOW_REFETCH_MS)
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('shown')
  })

  it('is "not available" when it is still not stored ten minutes after it was sent', async () => {
    rows = []
    draw('2026-12-24T09:50:05Z')
    await tick(0)
    expect(el.textContent).not.toContain('Not available')
    await tick(REFETCH_MS * 2)
    expect(el.textContent).toContain('Not available')
    // A row can still land (a re-drive), so it is read again, slowly.
    const reads = surface.attachment.mock.calls.length
    await tick(REFETCH_MS * 3)
    expect(surface.attachment).toHaveBeenCalledTimes(reads)
    rows = [{ state: 'attached' } as Attachment]
    await tick(SLOW_REFETCH_MS)
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('shown')
  })

  it("is a placeholder, not 'not available', while an old file's first read is in flight", async () => {
    let land: (r: Attachment) => void = () => {}
    surface.attachment.mockImplementationOnce(() => new Promise((r) => (land = r)))
    draw('2026-12-24T09:00:00Z')
    await tick(0)
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('placeholder')
    await act(async () => { land({ state: 'attached' } as Attachment); await Promise.resolve() })
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('shown')
  })

  it('reads again after a failed read, and shows the file once a read lands', async () => {
    surface.attachment.mockImplementationOnce(() => Promise.reject(new Error('502')))
    rows = [{ state: 'attached' } as Attachment]
    draw('2026-12-24T09:00:00Z')
    await tick(0)
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('placeholder')
    await tick(SLOW_REFETCH_MS)
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('shown')
  })

  it('keeps an uploading row a placeholder past ten minutes, read slowly, until it is attached', async () => {
    rows = [{ state: 'uploading' } as Attachment, { state: 'uploading' } as Attachment, { state: 'attached' } as Attachment]
    draw('2026-12-24T09:00:00Z')
    await tick(0)
    expect(el.textContent).not.toContain('Not available')
    await tick(REFETCH_MS)
    expect(surface.attachment).toHaveBeenCalledTimes(1)
    await tick(SLOW_REFETCH_MS)
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('placeholder')
    await tick(SLOW_REFETCH_MS)
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('shown')
  })

  it('draws a settled file again with no read', async () => {
    rows = [{ state: 'attached' } as Attachment]
    draw('2026-12-24T10:00:00Z', 'at_once')
    await tick(0)
    act(() => root.unmount())
    root = createRoot(el)
    draw('2026-12-24T10:00:00Z', 'at_once')
    await tick(0)
    expect(surface.attachment).toHaveBeenCalledTimes(1)
    expect(el.querySelector('[data-slot="file-item"]')!.getAttribute('data-state')).toBe('shown')
  })
})
