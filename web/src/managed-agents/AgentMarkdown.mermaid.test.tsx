// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}))
vi.mock('mermaid', () => ({ default: mermaid }))

const { AgentMarkdown } = await import('./AgentMarkdown')
const { RENDER_DELAY_MS } = await import('./MermaidBlock')

describe('mermaid blocks in AgentMarkdown', () => {
  let container: HTMLDivElement
  let root: Root
  let n = 0
  // Rendered diagrams are cached by source, so each test draws its own.
  let graph: string

  function show(text: string) {
    act(() => root.render(<AgentMarkdown>{text}</AgentMarkdown>))
  }

  async function settle() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RENDER_DELAY_MS + 10)
    })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    graph = `graph TD\n  A${++n} --> B`
    mermaid.initialize.mockReset()
    mermaid.render.mockReset()
    mermaid.render.mockImplementation((id: string) =>
      Promise.resolve({ svg: `<svg id="${id}"><text>drawn</text></svg>` }),
    )
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
  })

  it('draws agent-written diagrams in strict mode, which keeps scripts and HTML out of the page', async () => {
    show(`\`\`\`mermaid\n${graph}\n\`\`\``)
    await settle()
    expect(mermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ securityLevel: 'strict' }),
    )
  })
})
