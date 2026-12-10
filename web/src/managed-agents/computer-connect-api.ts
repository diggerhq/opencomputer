import { z } from 'zod'
import { apiFetch } from '@/api/client'

// A Connect link from a Slack thread (serverless-agents-ws work 080, step 3):
// the Grant button gives a person with nothing to grant yet a one-time link
// here, to connect the service and grant it to the session that asked.

export const connectionLinkViewSchema = z.object({
  service: z.enum(['linear', 'gmail', 'calendar', 'drive', 'sheets']),
  name: z.string(),
  requestedBy: z.string().nullable(),
  threadUrl: z.string().nullable(),
  scopes: z.array(z.enum(['session', 'user'])),
  connections: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      displayName: z.string().nullable(),
    }),
  ),
})

export type ConnectionLinkView = z.infer<typeof connectionLinkViewSchema>
export type GrantScope = ConnectionLinkView['scopes'][number]

/** Opens the link: it becomes this person's, and lists their own connections for the service. */
export function openConnectionLink(link: string) {
  return apiFetch(
    '/managed-agents/computer/connection-link',
    { method: 'POST', body: JSON.stringify({ link }) },
    connectionLinkViewSchema,
  )
}

/** Grants one of this person's connections; the link is spent. */
export function grantFromConnectionLink(
  link: string,
  connectionId: string,
  scope: GrantScope,
) {
  return apiFetch(
    '/managed-agents/computer/connection-link/grant',
    { method: 'POST', body: JSON.stringify({ link, connectionId, scope }) },
    z.object({ granted: z.boolean() }),
  )
}
