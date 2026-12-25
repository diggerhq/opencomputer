import { describe, expect, it } from 'vitest'
import type {
  ManagedAgentDeployment,
  ManagedAgentSessionSummary,
} from './api'
import {
  sessionsForEnvironment,
} from './session-history'

function deployment(
  id: string,
  alias: string,
  agentId = 'reviewer',
): ManagedAgentDeployment {
  return {
    id,
    agentId,
    alias,
    channels: [],
    connections: [],
    createdAt: '2026-08-15T00:00:00.000Z',
    memory: [],
  }
}

function session(id: string, deploymentId: string): ManagedAgentSessionSummary {
  return {
    id,
    projectId: 'prj_test',
    agentId: 'reviewer',
    deploymentId,
    environment: 'development',
    status: 'idle',
    source: 'playground',
    labels: {},
    createdAt: '2026-08-15T00:00:00.000Z',
    updatedAt: '2026-08-15T00:00:00.000Z',
    revision: 1,
    activity: { activeTurnId: null, queued: 0, lastSettledTurn: null },
    result: null,
  }
}

describe('sessionsForEnvironment', () => {
  it('uses the recorded environment when an active deployment retains a preview label', () => {
    const reusedPreview = session('main-session', 'preview-3')
    reusedPreview.environment = 'default'

    expect(
      sessionsForEnvironment(
        [reusedPreview],
        [deployment('preview-3', 'pr-3')],
        'reviewer',
        'default',
      ).map(({ id }) => id),
    ).toEqual(['main-session'])
  })
})
