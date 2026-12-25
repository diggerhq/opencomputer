import { describe, expect, it } from 'vitest'
import { isHandheld } from './handheld'

describe('isHandheld', () => {
  it('tells phones and tablets from computers', () => {
    const iphone =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS]'
    const android =
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'
    const mac =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
    const windows =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
    expect(isHandheld(iphone, 5)).toBe(true)
    expect(isHandheld(android, 5)).toBe(true)
    expect(isHandheld(mac, 5)).toBe(true) // an iPad
    expect(isHandheld(mac, 0)).toBe(false)
    expect(isHandheld(windows, 10)).toBe(false)
  })
})
