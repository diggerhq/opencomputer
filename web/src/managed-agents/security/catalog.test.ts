import { describe, expect, it } from 'vitest'
import {
  composeCellPrompt,
  type SwarmPayload,
} from './catalog'

const payload: SwarmPayload = {
  target: 'https://app.example.com',
  declarationAccepted: true,
  repositories: ['acme/web', 'acme/api'],
  cveIds: ['CVE-2026-1', 'CVE-2026-2'],
  model: 'GLM-5.3',
}

describe('swarm fan-out', () => {

  it('defaults to a passive scan — no browser, no login, scan_surface only', () => {
    const prompt = composeCellPrompt(payload, {
      cveId: 'CVE-2026-1',
      repositories: ['acme/web'],
    })
    expect(prompt).toContain('Scan mode: PASSIVE')
    expect(prompt).toContain('scan_surface')
    // The active-only affordances must not leak into a passive run.
    expect(prompt).not.toContain('headless Chromium is preinstalled')
    expect(prompt).not.toContain('SWARM_LOGIN_USERNAME')
    // Still feed-seeded (reading public intel is not probing).
    expect(prompt).toContain('cve.now')
  })

  it('does not log in when credentials are given but the scan stays passive', () => {
    const prompt = composeCellPrompt(
      { ...payload, authenticated: true, loginUrl: 'https://app.example.com/login' },
      { cveId: 'CVE-2026-1', repositories: ['acme/web'] },
    )
    // Active scan is the gate: no active flag, no login, whatever the creds say.
    expect(prompt).not.toContain('SWARM_LOGIN_USERNAME')
    expect(prompt).not.toContain('throwaway test account')
  })
})
