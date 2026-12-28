import { describe, expect, it } from 'vitest'
import { paywallRedirect } from './paywall'

describe('paywallRedirect (169)', () => {
  const computer = { needsPlan: true, computerEnabled: true }

  it('sends an unpaid org from any app page to setup', () => {
    for (const pathname of [
      '/computer/work',
      '/computer/work/t/abc',
      '/api-keys',
      '/computer/secrets',
      '/managed-agents/connections',
    ])
      expect(paywallRedirect(pathname, computer)).toBe('/')
  })

  it('keeps setup, Billing, Settings and CI open', () => {
    for (const pathname of [
      '/',
      '/getting-started',
      '/billing',
      '/settings',
      '/ci',
    ])
      expect(paywallRedirect(pathname, computer)).toBeNull()
    // Only those pages, not lookalikes.
    expect(paywallRedirect('/billing-old', computer)).toBe('/')
  })
})
