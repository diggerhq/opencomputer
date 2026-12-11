// Preview data for the CI routes (serverless-agents-ws work 168): the
// organization's CI settings and the CiQueue's live state.
//
// `?ci=` picks a scenario: live (default; CI on, two jobs on the computer),
// off (CI never turned on, so the defaults and the setup steps), permission
// (an installation still lacks the runner permission), busy (bursting past the
// guaranteed slots, jobs queued, failures with reasons, near the cap),
// missing (the routes answer 404, as before the router ships). Pair it with
// `?billing=max` (or trial / pro for the upgrade page).

import { ApiError } from './errors'

const SETTINGS = '/managed-agents/computer/settings'
const STATUS = '/managed-agents/computer/ci'
const MIN = 60_000
const ago = (min: number) => new Date(Date.now() - min * MIN).toISOString()

function scenario() {
  return typeof window === 'undefined'
    ? 'live'
    : (new URLSearchParams(window.location.search).get('ci') ?? 'live')
}

let saved: {
  enabled: boolean
  overflow: boolean
  overflowCapUsd: number
} | null = null

function settings() {
  const s = scenario()
  if (saved) return saved
  if (s === 'off') return undefined
  return { enabled: true, overflow: s !== 'permission', overflowCapUsd: 50 }
}

const job = (
  id: string,
  repository: string,
  workflow: string,
  name: string,
  status: string,
  ranOn: string | null,
  minutes: number | null,
  minAgo: number,
  reason: string | null = null,
  label = 'opencomputer',
) => ({
  id,
  repository,
  workflow,
  job: name,
  label,
  ranOn,
  status,
  reason,
  message: null,
  minutes,
  url: `https://github.com/${repository}/actions/runs/${id}`,
  at: ago(minAgo),
})

function status() {
  const s = scenario()
  const installations = [
    {
      id: '1',
      accountLogin: 'acme',
      accountType: 'Organization',
      runners: s === 'permission' ? 'missing' : 'granted',
      approveUrl:
        s === 'permission'
          ? 'https://github.com/organizations/acme/settings/installations/41000001/permissions/update'
          : null,
    },
    {
      id: '2',
      accountLogin: 'acme-labs',
      accountType: 'Organization',
      runners: 'granted',
      approveUrl: null,
    },
  ]
  if (s === 'off' || s === 'permission')
    return {
      github: { installations },
      slots: { guaranteed: 4, burst: 8, busy: 0 },
      queued: 0,
      usage: { since: ago(10 * 24 * 60), overflowMinutes: 0, overflowCents: 0 },
      jobs: [],
    }
  if (s === 'busy')
    return {
      github: { installations },
      slots: { guaranteed: 4, burst: 8, busy: 7 },
      queued: 3,
      usage: {
        since: ago(10 * 24 * 60),
        overflowMinutes: 36_210,
        overflowCents: 4_345.2,
      },
      jobs: [
        job(
          '9101',
          'acme/app',
          'CI',
          'test (22)',
          'running',
          'computer',
          null,
          1,
        ),
        job(
          '9100',
          'acme/app',
          'CI',
          'test (20)',
          'running',
          'overflow',
          null,
          2,
        ),
        job(
          '9099',
          'acme/infra',
          'Build',
          'docker',
          'running',
          'computer',
          null,
          3,
          null,
          'opencomputer-4cpu',
        ),
        job(
          '9098',
          'acme/app',
          'CI',
          'e2e',
          'failed',
          null,
          null,
          9,
          'cap_reached',
        ),
        job('9097', 'acme/app', 'CI', 'lint', 'succeeded', 'computer', 2, 14),
        job(
          '9096',
          'acme-labs/experiments',
          'CI',
          'test',
          'failed',
          'computer',
          6,
          31,
        ),
        job(
          '9095',
          'acme/app',
          'CI',
          'e2e',
          'failed',
          null,
          null,
          52,
          'credits_empty',
        ),
      ],
    }
  return {
    github: { installations },
    slots: { guaranteed: 4, burst: 8, busy: 2 },
    queued: 0,
    usage: {
      since: ago(10 * 24 * 60),
      overflowMinutes: 1_840,
      overflowCents: 220.8,
    },
    jobs: [
      job('8803', 'acme/app', 'CI', 'test', 'running', 'computer', null, 1),
      job('8802', 'acme/app', 'CI', 'lint', 'running', 'computer', null, 1),
      job(
        '8801',
        'acme/infra',
        'Build',
        'docker',
        'succeeded',
        'overflow',
        7,
        38,
      ),
      job('8800', 'acme/app', 'CI', 'test', 'succeeded', 'computer', 4, 41),
      job(
        '8799',
        'acme-labs/experiments',
        'CI',
        'test',
        'failed',
        'computer',
        3,
        95,
      ),
    ],
  }
}

// Returns undefined for paths it does not serve.
export function ciMock(path: string, method: string, input: unknown): unknown {
  const [pathname] = path.split('?')
  if (pathname !== SETTINGS && pathname !== STATUS) return undefined
  if (scenario() === 'missing') {
    if (pathname === STATUS) throw new ApiError('Not found', 404)
    if (method === 'PATCH')
      throw new ApiError('Unknown field ci.', 400, 'invalid_request')
    return { settings: { apiAccessDefault: 'owner' } }
  }
  if (pathname === SETTINGS) {
    if (method === 'PATCH') {
      const body = JSON.parse(typeof input === 'string' ? input : '{}') as {
        ci?: typeof saved
      }
      if (body.ci) saved = body.ci
    }
    const ci = settings()
    return { settings: { apiAccessDefault: 'owner', ...(ci ? { ci } : {}) } }
  }
  return method === 'GET' ? status() : undefined
}
