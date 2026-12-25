// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ImageView } from './ImageView'

let root: Root
let at: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  at = document.body.appendChild(document.createElement('div'))
  root = createRoot(at)
})
afterEach(() => {
  act(() => root.unmount())
  at.remove()
  vi.unstubAllGlobals()
})

function show(natural: number) {
  act(() => root.render(<ImageView src="a.png" alt="sheet" />))
  const img = at.querySelector('img')!
  Object.defineProperty(img, 'naturalWidth', { value: natural })
  Object.defineProperty(img, 'clientWidth', { value: 300 })
  act(() => void img.dispatchEvent(new Event('load')))
}
const button = () => at.querySelector<HTMLElement>('[role=button]')

it('zooms only an image that fitting shrank', () => {
  show(300)
  expect(button()).toBeNull()
})

it('toggles with Space, and keeps it from the app, which closes the result on it', () => {
  show(1600)
  const app = vi.fn()
  window.addEventListener('keydown', app)
  const space = () =>
    act(
      () =>
        void button()!.dispatchEvent(
          new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
        ),
    )
  space()
  expect(button()!.title).toBe('Click to fit')
  space()
  expect(button()!.title).toBe('Click to see full size')
  expect(app).not.toHaveBeenCalled()
  window.removeEventListener('keydown', app)
})
