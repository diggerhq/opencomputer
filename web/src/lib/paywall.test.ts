import { describe, expect, it } from 'vitest'
import { paywallRedirect } from './paywall'

describe('paywallRedirect (169)', () => {
  const computer = { needsPlan: true, computerEnabled: true }

  it('lets everyone with a plan or a live trial through', () => {
    for (const pathname of ['/computer/work', '/automations', '/api-keys'])
      expect(
        paywallRedirect(pathname, { needsPlan: false, computerEnabled: true }),
      ).toBeNull()
  })

  it('sends an unpaid org from any app page to setup', () => {
    for (const pathname of [
      '/computer/work',
      '/computer/work/t/abc',
      '/automations',
      '/api-keys',
      '/new',
      '/projects/p1',
      '/computer/secrets',
      '/security',
    ])
      expect(paywallRedirect(pathname, computer)).toBe('/')
  })

  it('keeps setup, Billing, Settings, the model-access callback and CI open', () => {
    for (const pathname of [
      '/',
      '/getting-started',
      '/billing',
      '/settings',
      '/model-access/callback',
      '/ci',
    ])
      expect(paywallRedirect(pathname, computer)).toBeNull()
    // Only those pages, not lookalikes.
    expect(paywallRedirect('/billing-old', computer)).toBe('/')
  })

  it("sends an org without its computer to Billing's plans", () => {
    const legacy = { needsPlan: true, computerEnabled: false }
    expect(paywallRedirect('/', legacy)).toBe('/billing?from=paywall#plans')
    expect(paywallRedirect('/automations', legacy)).toBe(
      '/billing?from=paywall#plans',
    )
    expect(paywallRedirect('/billing', legacy)).toBeNull()
  })
})
