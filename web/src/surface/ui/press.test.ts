// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { once } from './press'

afterEach(() => vi.restoreAllMocks())

it('takes the first of two close taps, though the second is on another button', () => {
  let now = 10_000
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const merge = vi.fn()
  const done = vi.fn()
  once(merge)
  now += 200
  once(done)
  expect(merge).toHaveBeenCalledOnce()
  expect(done).not.toHaveBeenCalled()
  now += 400
  once(done)
  expect(done).toHaveBeenCalledOnce()
})
