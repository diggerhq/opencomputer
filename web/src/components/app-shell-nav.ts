import {
  ArrowLeft,
  BookOpen,
  Bot,
  BrainCircuit,
  CalendarClock,
  Database,
  KeySquare,
  MessagesSquare,
  Plug,
  Radar,
  Rocket,
  Settings,
  Webhook,
  type LucideIcon,
} from 'lucide-react'

type NavItem = {
  to: string
  label: string
  icon: LucideIcon
  end?: boolean
  preview?: boolean
}

export type NavGroup = {
  label?: string
  items: NavItem[]
  collapsible?: boolean
  landingTo?: string
}

export function managedAgentsNav(options: {
  projectId?: string
  computerEnabled?: boolean
  swarmEnabled?: boolean
}): NavGroup[] {
  const groups: NavGroup[] = []

  if (options.projectId) {
    const projectPath = `/projects/${encodeURIComponent(options.projectId)}`
    groups.push(
      {
        items: [
          {
            to: '/automations',
            label: 'Back to all automations',
            icon: ArrowLeft,
          },
        ],
      },
      {
        items: [
          // Only CVE Swarm projects declare the findings resource, so the
          // Swarms list is offered just for them.
          ...(options.swarmEnabled
            ? [{ to: `${projectPath}/swarms`, label: 'Swarms', icon: Radar }]
            : []),
          {
            to: `${projectPath}/deployments`,
            label: 'Deployments',
            icon: Rocket,
          },
          {
            to: `${projectPath}/sessions`,
            label: 'Sessions',
            icon: MessagesSquare,
          },
          {
            to: `${projectPath}/schedules`,
            label: 'Schedules',
            icon: CalendarClock,
          },
          {
            to: `${projectPath}/webhooks`,
            label: 'Webhooks',
            icon: Webhook,
          },
          {
            to: `${projectPath}/memory`,
            label: 'Memory',
            icon: BookOpen,
          },
          {
            to: `${projectPath}/database`,
            label: 'Database',
            icon: Database,
          },
          {
            to: `${projectPath}/secrets`,
            label: 'Secrets',
            icon: KeySquare,
          },
          {
            to: `${projectPath}/connections`,
            label: 'Connections',
            icon: Plug,
          },
          {
            to: `${projectPath}/byok`,
            label: 'BYOK',
            icon: BrainCircuit,
          },
          {
            to: projectPath,
            label: 'Debug playground',
            icon: Bot,
            end: true,
          },
          {
            to: `${projectPath}/settings`,
            label: 'Settings',
            icon: Settings,
          },
        ],
      },
    )

    return groups
  }

  // Computer, Work, Secrets, Automations, and Connections live in the
  // account menu. A project page keeps only that project's own links.
  return groups
}
