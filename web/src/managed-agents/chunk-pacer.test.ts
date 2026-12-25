import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessageChunk } from 'ai'
import { UIMessageChunkPacer } from './chunk-pacer'

function collect() {
  const out: UIMessageChunk[] = []
  return { out, sink: (chunk: UIMessageChunk) => out.push(chunk) }
}

const text = (out: UIMessageChunk[]) =>
  out
    .filter((chunk) => chunk.type === 'text-delta')
    .map((chunk) => (chunk as { delta: string }).delta)

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('UIMessageChunkPacer', () => {

  it('keeps non-text chunks in order relative to the text around them', () => {
    const { out, sink } = collect()
    const pacer = new UIMessageChunkPacer(sink, { intervalMs: 10, catchUpMs: 10 })
    pacer.push({ type: 'text-delta', id: 't', delta: 'one' })
    pacer.push({
      type: 'tool-input-available',
      toolCallId: 'c',
      toolName: 'x',
      input: {},
    })
    pacer.push({ type: 'text-delta', id: 't', delta: 'two' })
    expect(out).toEqual([])

    vi.advanceTimersByTime(10)
    expect(out.map((c) => c.type)).toEqual(['text-delta', 'tool-input-available'])
    expect(text(out)).toEqual(['one'])
    vi.advanceTimersByTime(10)
    expect(text(out)).toEqual(['one', 'two'])
  })
})
