import { describe, expect, it } from 'vitest'
import { BrainCircuit, Database, KeySquare } from 'lucide-react'
import { managedAgentsNav } from './app-shell-nav'

describe('managed agents navigation', () => {
  const defaults = {}

  it('keeps Computer, Work, Secrets, Automations, and Connections out of the sidebar', () => {
    expect(
      managedAgentsNav({ ...defaults, computerEnabled: true }).flatMap(
        (group) => group.items.map((item) => item.label),
      ),
    ).toEqual([])
    expect(
      managedAgentsNav(defaults).flatMap((group) =>
        group.items.map((item) => item.label),
      ),
    ).toEqual([])
  })

  it('shows project navigation only after a project is selected', () => {
    const nav = managedAgentsNav({ ...defaults, projectId: 'project one' })

    expect(nav[0]?.items.map((item) => item.label)).toEqual([
      'Back to all automations',
    ])
    expect(nav[1]?.items.map((item) => item.label)).toEqual([
      'Deployments',
      'Sessions',
      'Schedules',
      'Webhooks',
      'Memory',
      'Database',
      'Secrets',
      'Connections',
      'BYOK',
      'Debug playground',
      'Settings',
    ])
    expect(
      nav[1]?.items.find((item) => item.label === 'Debug playground')?.to,
    ).toBe('/projects/project%20one')
    expect(nav[1]?.items[nav[1].items.length - 1]?.to).toBe(
      '/projects/project%20one/settings',
    )
    expect(nav[1]?.items.find((item) => item.label === 'Secrets')?.icon).toBe(
      KeySquare,
    )
    expect(nav[1]?.items.find((item) => item.label === 'Database')?.icon).toBe(
      Database,
    )
    expect(nav[1]?.items.find((item) => item.label === 'Connections')?.to).toBe(
      '/projects/project%20one/connections',
    )
    expect(nav[1]?.items.find((item) => item.label === 'BYOK')?.icon).toBe(
      BrainCircuit,
    )
  })

  it('shows only project-scoped navigation inside a project', () => {
    expect(
      managedAgentsNav({
        projectId: 'project-one',
      }).map((group) => group.label),
    ).toEqual([undefined, undefined])
  })
})
