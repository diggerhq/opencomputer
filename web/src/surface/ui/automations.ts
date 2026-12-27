// The code-defined schedules of the organization's agent projects, for Scheduled (design 027 4.3). They
// are read from where the project's own page reads them, one read for each deployed agent, and only
// while the page is open. A development deployment runs none by itself, so it is not asked.

export interface Automation {
  id: string
  project: string
  does: string
  cron: string
  timezone: string
  nextAt: string
  lastAt: string | null
  paused: boolean
  href: string
}

export async function readAutomations(): Promise<Automation[]> {
  // The dashboard's API client, with every shape it reads: not in the surface's own chunk.
  const api = await import('@/managed-agents/api')
  const deployed = (await api.getManagedProjects()).flatMap((p) =>
    p.environments
      .filter((e) => e.activeDeploymentId && e.name !== 'development')
      .flatMap((e) => p.agents.map((a) => ({ project: p, environment: e.name, agent: a }))),
  )
  const read = await Promise.allSettled(
    deployed.map(async ({ project, environment, agent }) =>
      (await api.getManagedAgentSchedules(project.id, agent.id, environment))
        .filter((s) => s.status !== 'manual')
        .map((s) => ({
          id: `${project.id}:${environment}:${agent.id}:${s.id}`,
          project: project.name,
          does: s.dispatch.text?.trim() || s.id,
          cron: s.cron,
          timezone: s.timezone,
          nextAt: s.nextRunAt,
          lastAt: s.lastRunAt ?? null,
          paused: s.status === 'paused',
          href: `/projects/${encodeURIComponent(project.id)}/schedules?${new URLSearchParams({ agent: agent.id, ...(environment === 'default' ? {} : { environment }) })}`,
        })),
    ),
  )
  // One project that does not answer hides its own, not the others'.
  return read.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])).sort((a, b) => a.nextAt.localeCompare(b.nextAt))
}
