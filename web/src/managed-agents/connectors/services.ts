import type { ManagedAgentConnection } from '../api'

// The services OpenComputer connects to itself, and which of them an account is at.

export const SERVICES = [
  { id: 'linear', name: 'Linear' },
  { id: 'gmail', name: 'Gmail' },
  { id: 'calendar', name: 'Google Calendar' },
  { id: 'drive', name: 'Google Drive' },
  { id: 'sheets', name: 'Google Sheets' },
] as const
export type Service = (typeof SERVICES)[number]

// A Google grant's scopes say which service it is; the provider does not.
// Sheets is checked before Drive because a Sheets grant carries drive scopes
// too, and Drive first would claim it.
const GOOGLE_SCOPES = [
  ['calendar', '/auth/calendar'],
  ['sheets', '/auth/spreadsheets'],
  ['drive', '/auth/drive'],
  ['gmail', '/auth/gmail.'],
] as const

export function serviceOf(
  connection: ManagedAgentConnection,
): Service['id'] | 'github' | undefined {
  if (connection.provider === 'github') return 'github'
  if (connection.provider === 'linear') return 'linear'
  if (connection.provider !== 'google') return undefined
  // Returning undefined here strands the connection: it cannot be removed.
  return GOOGLE_SCOPES.find(([, scope]) =>
    connection.scopes.some((s) => s.toLowerCase().includes(scope)),
  )?.[0]
}
