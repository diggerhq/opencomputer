import { z } from 'zod'
import { apiFetch } from '@/api/client'

const githubInstallationSchema = z.object({
  id: z.string(),
  githubInstallationId: z.number(),
  accountLogin: z.string(),
  accountType: z.string(),
  repositorySelection: z.enum(['all', 'selected']),
  state: z.enum(['active', 'suspended', 'deleted']),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const githubConnectionsSchema = z.object({
  connections: z.array(githubInstallationSchema),
  app: z.object({ slug: z.string() }).nullable(),
})

const githubConnectSchema = z.object({
  installUrl: z.string().url(),
  authorizeUrl: z.string().url(),
})

const connectionSchema = z.object({
  id: z.string(),
  kind: z.enum(['tool', 'channel']),
  provider: z.string(),
  label: z.string(),
  agentId: z.string().optional().default(''),
  alias: z.string().optional().default(''),
  displayName: z.string().nullish(),
  scopes: z.array(z.string()).optional().default([]),
  status: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const connectionsResponseSchema = z.object({
  connections: z.array(connectionSchema),
})

const connectionLinkSchema = z.object({
  connectionId: z.string(),
  service: z.string(),
  label: z.string(),
  status: z.enum(['connected', 'pending']),
  authorizationUrl: z.string().url().optional(),
})

const connectionDisconnectSchema = z.object({
  connectionId: z.string(),
  service: z.string(),
  label: z.string(),
  status: z.string(),
})
export type ManagedAgentConnection = z.infer<typeof connectionSchema>

export async function getManagedGitHubConnections() {
  return apiFetch('/managed-agents/github', undefined, githubConnectionsSchema)
}

export async function addManagedGitHubConnection(mode: 'install' | 'existing') {
  const result = await apiFetch(
    '/managed-agents/github/connect',
    { method: 'POST', body: '{}' },
    githubConnectSchema,
  )
  return mode === 'existing' ? result.authorizeUrl : result.installUrl
}

export async function getManagedAgentConnections() {
  return (
    await apiFetch(
      '/managed-agents/connections',
      undefined,
      connectionsResponseSchema,
    )
  ).connections.filter((connection) => connection.kind === 'tool')
}

export async function linkManagedAgentConnection(
  service: string,
  label: string,
) {
  return apiFetch(
    '/managed-agents/connections/link',
    {
      method: 'POST',
      body: JSON.stringify({ service, label }),
    },
    connectionLinkSchema,
  )
}

export async function disconnectManagedAgentConnection(
  provider: 'google' | 'github' | 'linear',
  service: string,
  connectionId: string,
) {
  const query = new URLSearchParams({ service, connectionId })
  return apiFetch(
    `/managed-agents/connections/${provider}?${query.toString()}`,
    { method: 'DELETE' },
    connectionDisconnectSchema,
  )
}
