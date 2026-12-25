import { describe, expect, it } from 'vitest'
import type {
  ManagedAgentChannel,
  ManagedAgentDeployment,
  ManagedProjectOverview,
} from './api'
import {
  slackSlotsForEnvironment,
} from './slack-setup'

const project: ManagedProjectOverview['project'] = {
  id: 'prj_1',
  slug: 'slack-coder',
  name: 'slack-coder',
  environmentMode: 'legacy',
  environments: [
    {
      name: 'development',
      agentId: 'coder',
      activeDeploymentId: 'dep_coder',
      updatedAt: '2026-09-17T00:00:00.000Z',
    },
  ],
  agents: [
    { id: 'coder', name: 'Coder' },
    { id: 'reviewer', name: 'Reviewer' },
  ],
  createdAt: '2026-09-17T00:00:00.000Z',
  updatedAt: '2026-09-17T00:00:00.000Z',
}

function deployment(
  agentId: string,
  reference?: Partial<NonNullable<ManagedAgentDeployment['projectDeployment']>>,
): ManagedAgentDeployment {
  return {
    id: `dep_${agentId}`,
    agentId,
    alias: 'development',
    channels: [],
    connections: [],
    createdAt: '2026-09-17T00:00:00.000Z',
    memory: [],
    projectDeployment: reference
      ? {
          id: 'pd_1',
          digest: 'digest',
          localAgentId: agentId,
          agents: [],
          resources: {
            channels: [],
            channelRegistrations: [],
            schedules: [],
            ...reference.resources,
          },
          ...reference,
        }
      : undefined,
  }
}

function connection(
  overrides: Partial<ManagedAgentChannel> = {},
): ManagedAgentChannel {
  return {
    id: 'channel_1',
    channel: 'slack',
    channelId: 'slack',
    agentId: 'coder',
    alias: 'development',
    status: 'connected',
    createdAt: '2026-09-17T00:00:00.000Z',
    updatedAt: '2026-09-17T00:00:00.000Z',
    destinations: [],
    agents: [],
    ...overrides,
  }
}

describe('slack setup slots', () => {

  it('keys an unconnected declared channel by the first registered agent in sorted order', () => {
    const resources = {
      channels: [
        { id: 'team-slack', type: 'slack' as const, destinations: {} },
      ],
      channelRegistrations: [
        { agentId: 'reviewer', channelId: 'team-slack', triggers: [] },
        { agentId: 'coder', channelId: 'team-slack', triggers: [] },
      ],
      schedules: [],
    }
    const agents = [
      { localId: 'coder', agentId: 'coder' },
      { localId: 'reviewer', agentId: 'reviewer' },
    ]
    const forward = slackSlotsForEnvironment({
      project,
      deployments: [
        deployment('coder', { agents, resources }),
        deployment('reviewer', { agents, resources, localAgentId: 'reviewer' }),
      ],
      channels: [],
      environment: 'development',
    })
    const reversed = slackSlotsForEnvironment({
      project,
      deployments: [
        deployment('reviewer', { agents, resources, localAgentId: 'reviewer' }),
        deployment('coder', { agents, resources }),
      ],
      channels: [],
      environment: 'development',
    })
    expect(forward[0]?.agentId).toBe('coder')
    expect(reversed[0]?.agentId).toBe('coder')
    expect(reversed[0]?.consumers).toEqual(['coder', 'reviewer'])
  })

  it('keys the slot by the agent that owns the existing connection and takes its consumers', () => {
    const slots = slackSlotsForEnvironment({
      project,
      deployments: [
        deployment('coder', {
          resources: {
            channels: [{ id: 'team-slack', type: 'slack', destinations: {} }],
            channelRegistrations: [],
            schedules: [],
          },
        }),
      ],
      channels: [
        connection({
          channelId: 'team-slack',
          agentId: 'reviewer',
          agents: ['reviewer', 'coder'],
        }),
        // Another environment's connection never matches.
        connection({
          id: 'channel_prod',
          channelId: 'team-slack',
          alias: 'production',
        }),
        // Neither does a disconnected one.
        connection({
          id: 'channel_old',
          channelId: 'team-slack',
          status: 'disconnected',
        }),
      ],
      environment: 'development',
    })
    expect(slots[0]).toEqual(
      expect.objectContaining({
        agentId: 'reviewer',
        // Consumers are shown in sorted order whatever the platform's order.
        consumers: ['coder', 'reviewer'],
      }),
    )
    expect(slots[0]?.connection?.id).toBe('channel_1')
  })
})
