import { describe, expect, it } from 'vitest'
import { arrivalDecision } from './arrival'

const ready = {
  computer: 'ready' as const,
  hasComputer: false,
  sessions: 'ready' as const,
  sessionCount: 0,
  projects: 'ready' as const,
  projectCount: 0,
}

describe('arrival', () => {
  it('holds the skeleton until the computer and, when needed, its sessions are known', () => {
    expect(arrivalDecision({ ...ready, computer: 'loading' })).toBe('loading')
    expect(
      arrivalDecision({
        ...ready,
        hasComputer: true,
        sessions: 'loading',
      }),
    ).toBe('loading')
  })

  it('lands on work once a session exists, before projects are read', () => {
    expect(
      arrivalDecision({
        ...ready,
        hasComputer: true,
        sessionCount: 1,
        projects: 'loading',
        projectCount: 0,
      }),
    ).toBe('work')
  })

  it('lands on work for a workspace that already has projects, even with no session', () => {
    expect(arrivalDecision({ ...ready, projectCount: 2 })).toBe('work')
  })

  it('shows setup only when the server has neither sessions nor projects', () => {
    expect(arrivalDecision(ready)).toBe('onboarding')
  })

  it('does not show setup when a read fails', () => {
    expect(arrivalDecision({ ...ready, computer: 'error' })).toBe('work')
    expect(
      arrivalDecision({ ...ready, hasComputer: true, sessions: 'error' }),
    ).toBe('work')
    expect(arrivalDecision({ ...ready, projects: 'error' })).toBe('work')
  })

  it('waits for projects before calling a session-less workspace new', () => {
    expect(arrivalDecision({ ...ready, projects: 'loading' })).toBe('loading')
  })
})
