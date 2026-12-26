import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectsHome from './Home'

import { AuthContext } from '@/hooks/useAuth'

const authWith = (
  computerEnabled: boolean,
  onboardingExperience?: 'automations',
) =>
  ({
    user: {
      id: 'u1',
      email: 'a@b.c',
      orgId: 'org_1',
      computerEnabled,
      onboardingExperience,
    },
    loading: false,
    error: null,
    switchOrg: async () => {},
    refreshUser: async () => {},
  }) as const

function renderProjects(
  projects: unknown[],
  archived: unknown[] = [],
  computerEnabled = true,
  list = false,
  {
    billing,
    experience,
  }: { billing?: unknown; experience?: 'automations' } = {},
) {
  const queryClient = new QueryClient()
  queryClient.setQueryData(['managed-projects'], projects)
  queryClient.setQueryData(['managed-projects', 'archived'], archived)
  if (billing) queryClient.setQueryData(['autumn-billing'], billing)

  return renderToStaticMarkup(
    <AuthContext.Provider value={authWith(computerEnabled, experience)}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ProjectsHome list={list} />
        </MemoryRouter>
      </QueryClientProvider>
    </AuthContext.Provider>,
  )
}

describe('the setup paywall (169)', () => {
  // As signup leaves a new org (169): halted with no plan and no trial.
  const unpaid = {
    usagePlan: 'base',
    isHalted: true,
    haltReason: 'no_plan',
    trialStartedAt: null,
    trialEndsAt: null,
  }
  // Setup remembers a GitHub skip; this suite renders on the server.
  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps an unpaid org in setup, even one sent to automations', () => {
    for (const experience of [undefined, 'automations'] as const) {
      const markup = renderProjects([], [], true, false, {
        billing: unpaid,
        experience,
      })
      // Setup's own shell (its account menu), not the landing skeleton.
      expect(markup).not.toContain('aria-label="Loading work"')
      expect(markup).toContain('aria-label="Loading"')
    }
  })
})
