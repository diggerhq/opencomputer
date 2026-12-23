import { createContext, useContext } from 'react'
import type { MeResponse, OrgInfo } from '../api/client'

export const ME_QUERY_KEY = ['me'] as const

export interface AuthUser {
  id: string
  email: string
  orgId: string
  orgs?: OrgInfo[]
  computerEnabled?: boolean
  onboardingExperience?: MeResponse['onboardingExperience']
  /** When this membership started. Sharing events use it for `new_to_org`. */
  memberSince?: string
  authMode?: string
  capabilities?: {
    signOut: boolean
    manageMembers: boolean
    switchOrganizations: boolean
  }
}

export interface AuthContextValue {
  user: AuthUser | null
  loading: boolean
  error: string | null
  switchOrg: (orgId: string) => Promise<void>
  refreshUser: () => Promise<void>
}

// Nullable context: `useAuth` throws when used outside <AuthProvider>, so
// consumers never have to handle a placeholder default.
export const AuthContext = createContext<AuthContextValue | null>(null)

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider')
  return ctx
}
