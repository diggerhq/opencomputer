import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ProjectsHome from './Home'
import { INSTALL_CLI_COMMAND } from './ProjectOnboarding'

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

describe('projects home onboarding', () => {
  it('sends an organization without projects to the computer, not CLI onboarding', () => {
    // An organization's first screen is its computer (work 052).
    const markup = renderProjects([])

    expect(markup).not.toContain(INSTALL_CLI_COMMAND)
    expect(markup).not.toContain('Create project')
  })

  it('keeps CLI onboarding for an organization without the computer (rollout flag)', () => {
    const markup = renderProjects([], [], false)

    expect(markup).toContain(INSTALL_CLI_COMMAND)
  })

  it('sends every visit without projects to the computer, not just the first', () => {
    // A once-per-session redirect showed project onboarding to new signups
    // whenever / had rendered before.
    expect(renderProjects([])).not.toContain(INSTALL_CLI_COMMAND)
    expect(renderProjects([])).not.toContain(INSTALL_CLI_COMMAND)
  })

  it('sends New project to the same CLI onboarding route', () => {
    const now = new Date().toISOString()
    const markup = renderProjects(
      [
        {
          id: 'project_1',
          slug: 'support',
          name: 'Support',
          environments: [{ name: 'development', updatedAt: now }],
          agents: [{ id: 'agent_1', name: 'Support agent' }],
          createdAt: now,
          updatedAt: now,
        },
      ],
      [],
      true,
      true,
    )

    expect(markup).toContain('New project')
    expect(markup).toContain('href="/new"')
    expect(markup).not.toContain('Start from a template')
  })

  it('offers each project its own archive control, named after the project', () => {
    const now = new Date().toISOString()
    const markup = renderProjects(
      [
        {
          id: 'project_1',
          slug: 'support',
          name: 'Support',
          environments: [{ name: 'development', updatedAt: now }],
          agents: [{ id: 'agent_1', name: 'Support agent' }],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'project_2',
          slug: 'billing',
          name: 'Billing',
          environments: [{ name: 'development', updatedAt: now }],
          agents: [],
          createdAt: now,
          updatedAt: now,
        },
      ],
      [],
      true,
      true,
    )

    expect(markup).toContain('aria-label="Archive Support"')
    expect(markup).toContain('aria-label="Archive Billing"')
    expect(markup).not.toContain('Archive project')
  })

  it('hides archived projects behind a collapsed restore section', () => {
    const now = new Date().toISOString()
    const markup = renderProjects(
      [],
      [
        {
          id: 'project_1',
          slug: 'support',
          name: 'Support',
          environments: [],
          agents: [{ id: 'agent_1', name: 'Support agent' }],
          archivedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ],
      true,
      true,
    )

    expect(markup).toContain('<details class="group space-y-3">')
    expect(markup).not.toContain('<details open=""')
    expect(markup).toContain('Archived (1)')
    expect(markup).toContain('Support')
    expect(markup).toContain('Restore')
  })
})

describe('the setup paywall (169)', () => {
  // As signup leaves a new org (169): halted with no plan and no trial.
  const unpaid = {
    usagePlan: 'base',
    isHalted: true,
    haltReason: 'no_plan',
    trialStartedAt: null,
    trialEndsAt: null,
  }
  const paid = {
    ...unpaid,
    usagePlan: 'max',
    isHalted: false,
    haltReason: null,
  }
  // Setup remembers a GitHub skip; this suite renders on the server.
  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('holds the landing until billing answers', () => {
    expect(renderProjects([], [], true)).toContain('aria-label="Loading work"')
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

  it('lands a paid org as before', () => {
    const markup = renderProjects([], [], true, false, { billing: paid })
    // Still deciding between setup and work from the computer's sessions.
    expect(markup).toContain('aria-label="Loading work"')
  })

  it('leaves an org without its computer to the route guard', () => {
    const markup = renderProjects([], [], false, false, { billing: unpaid })
    expect(markup).toContain(INSTALL_CLI_COMMAND)
  })
})
