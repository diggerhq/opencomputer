import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import {
  attachManagedProjectServiceConnection,
  authorizeManagedLinearConnection,
  collectManagedAgentEventPages,
  createManagedLinearConnection,
  disconnectManagedLinearConnection,
  displayManagedAgentName,
  detachManagedProjectServiceConnection,
  listManagedProjectServiceConnections,
  listManagedLinearConnections,
  setManagedLinearCredentials,
  fetchManagedAgentWorkspaceObject,
  latestManagedAgentModelRoute,
  managedAgentModelRoute,
  managedAgentRenderDebug,
} from './api'

afterEach(() => vi.restoreAllMocks())

describe('fetchManagedAgentWorkspaceObject', () => {
  it('fetches the signed object without platform credentials or redirects', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(new Uint8Array([1, 2, 3])))

    const response = await fetchManagedAgentWorkspaceObject(
      'https://objects.example.test/artifact?signature=test',
    )

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    )
    expect(fetch).toHaveBeenCalledWith(
      'https://objects.example.test/artifact?signature=test',
      expect.objectContaining({ credentials: 'omit', redirect: 'error' }),
    )
  })
})

describe('collectManagedAgentEventPages', () => {
  it('follows event cursors until the API returns an empty page', async () => {
    const cursors: number[] = []
    const pages = new Map([
      [0, [{ seq: 1 }, { seq: 500 }]],
      [500, [{ seq: 501 }]],
      [501, []],
    ])

    const events = await collectManagedAgentEventPages((after) => {
      cursors.push(after)
      return Promise.resolve(
        (pages.get(after) ?? []).map(({ seq }) => ({
          seq,
          type: 'message.delta',
          data: { text: String(seq) },
        })),
      )
    })

    expect(cursors).toEqual([0, 500, 501])
    expect(events.map(({ seq }) => seq)).toEqual([1, 500, 501])
  })
})

describe('Linear connections', () => {
  const connection = {
    id: 'lc_1',
    projectId: 'prj_1',
    environment: 'development',
    agentId: 'coder',
    name: 'Patch',
    status: 'pending',
    webhookUrl: 'https://hooks.example.test/v1/webhooks/linear/lc_1/token',
    createAppUrl: 'https://linear.app/settings/api/applications/new?name=Patch',
    health: {
      state: 'awaiting_credentials',
      message: 'Create the app in Linear, then paste its credentials.',
    },
    revision: 1,
    createdAt: '2026-10-02T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  it('sends the credentials once and keeps only the redacted connection', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json({
        connection: {
          ...connection,
          clientId: 'client-id',
          // Never sent by the platform; the schema drops unknown fields anyway.
          clientSecret: 'client-secret',
          health: { state: 'awaiting_authorization', message: 'Authorize.' },
        },
      }),
    )

    const updated = await setManagedLinearCredentials('lc_1', {
      clientId: 'client-id',
      clientSecret: 'client-secret',
      signingSecret: 'signing-secret',
    })

    expect(updated.health?.state).toBe('awaiting_authorization')
    expect(JSON.stringify(updated)).not.toContain('client-secret')
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe(
      '/api/dashboard/managed-agents/linear/connections/lc_1/credentials',
    )
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(init?.body as string)).toEqual({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      signingSecret: 'signing-secret',
    })
  })

})
