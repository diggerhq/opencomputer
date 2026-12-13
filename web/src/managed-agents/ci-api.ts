import { z } from 'zod'
import { apiFetch } from '@/api/client'

// CI runners on the computer (serverless-agents-ws work 168). Both routes are
// on the public `/api` base with the dashboard's cookie, like the sessions
// routes.
//
// TO BE WIRED (work 168 PR 4, router; PR 5, overflow):
// - Settings ride on the organization's existing session-API settings
//   (`GET`/`PATCH /managed-agents/computer/settings`, blue `settings.get` /
//   `settings.patch`), as `settings.ci` = OrgSettings.ci. Until PR 4 ships it
//   the field is absent and a PATCH of it is refused; the page shows the
//   defaults and the error.
// - `GET /managed-agents/computer/ci` is new: the CiQueue's live state, this
//   month's overflow usage, the GitHub permission state per installation and
//   recent jobs. It needs a blue route and a line in api-edge's
//   COMPUTER_API_ROUTES. Until then it answers 404, which the page reads as
//   "no CI data yet".
// The preview mock (src/api/mock-ci.ts) serves both.

export const ciSettingsSchema = z.object({
  enabled: z.boolean(),
  overflow: z.boolean(),
  overflowCapUsd: z.number(),
})
export type CiSettings = z.infer<typeof ciSettingsSchema>

/** What an organization has before it ever saved CI settings (work 168: both ticks on after onboarding, $100 cap). */
export const CI_DEFAULTS: CiSettings = {
  enabled: false,
  overflow: true,
  overflowCapUsd: 100,
}

const orgSettingsSchema = z.looseObject({
  settings: z.looseObject({ ci: ciSettingsSchema.optional() }),
})

// Statuses and reasons are strings, not enums, so a new server value never
// fails validation; the page compares them as strings.
const ciInstallationSchema = z.looseObject({
  id: z.string(),
  accountLogin: z.string(),
  accountType: z.string(),
  /** `granted`, or `missing` until an admin approves the runner permission on GitHub. */
  runners: z.string(),
  /** Where an admin approves it; null when there is nothing to approve. */
  approveUrl: z.string().nullable(),
})
export type CiInstallation = z.infer<typeof ciInstallationSchema>

const ciJobSchema = z.looseObject({
  id: z.string(),
  /** `owner/name`. */
  repository: z.string(),
  workflow: z.string(),
  job: z.string(),
  /** The `runs-on` label the job asked for. */
  label: z.string(),
  /** Where it ran: `computer`, `overflow`, or null when it never started. */
  ranOn: z.string().nullable(),
  /** `queued`, `running`, `succeeded`, `failed`, `cancelled`. */
  status: z.string(),
  /** Why OpenComputer failed the job (see CI_REASONS); null when it ran. */
  reason: z.string().nullable(),
  /** The server's sentence for a reason the page has no words for. */
  message: z.string().nullable(),
  minutes: z.number().nullable(),
  /** The job on GitHub. */
  url: z.string().nullable(),
  at: z.string(),
})
export type CiJob = z.infer<typeof ciJobSchema>

export const ciStatusSchema = z.looseObject({
  github: z.looseObject({ installations: z.array(ciInstallationSchema) }),
  /** Slot units: 1 per 2 vCPU / 8 GB job. */
  slots: z.looseObject({
    guaranteed: z.number(),
    burst: z.number(),
    busy: z.number(),
  }),
  queued: z.number(),
  /** This calendar month's overflow. Cents may be fractional. */
  usage: z.looseObject({
    since: z.string(),
    overflowMinutes: z.number(),
    overflowCents: z.number(),
  }),
  /** Newest first. */
  jobs: z.array(ciJobSchema),
})
export type CiStatus = z.infer<typeof ciStatusSchema>

export async function getCiSettings(): Promise<CiSettings | null> {
  const r = await apiFetch(
    '/managed-agents/computer/settings',
    undefined,
    orgSettingsSchema,
    '/api',
  )
  return r.settings.ci ?? null
}

/** Admins only. Sends the whole object so the server never merges halves. */
export async function putCiSettings(ci: CiSettings): Promise<CiSettings> {
  const r = await apiFetch(
    '/managed-agents/computer/settings',
    { method: 'PATCH', body: JSON.stringify({ ci }) },
    orgSettingsSchema,
    '/api',
  )
  return r.settings.ci ?? ci
}

export function getCiStatus() {
  return apiFetch(
    '/managed-agents/computer/ci',
    undefined,
    ciStatusSchema,
    '/api',
  )
}

// Every key starts with the organization so a switch never shows another
// organization's CI.
export const ciKeys = {
  settings: (org: string) => ['ci', org, 'settings'] as const,
  status: (org: string) => ['ci', org, 'status'] as const,
  installations: (org: string) => ['ci', org, 'installations'] as const,
}
