// Where `/`, `/getting-started`, and `/computer` go once auth is known.
// A session or an automation project on the server means this workspace has
// been here before, on any device. GitHub skipped in one browser is not a
// signal. While that is still unknown, stay on the skeleton: never the old
// shell, and never the setup screen.

export type Arrival = 'loading' | 'work' | 'onboarding'

export function arrivalDecision(input: {
  /** Computer status request. */
  computer: 'loading' | 'error' | 'ready'
  hasComputer: boolean
  /** Sessions are not asked for until a computer exists. */
  sessions: 'loading' | 'error' | 'ready'
  sessionCount: number
  projects: 'loading' | 'error' | 'ready'
  projectCount: number
}): Arrival {
  if (input.computer === 'loading') return 'loading'
  // A failed read must not show setup to someone who already lives here.
  if (input.computer === 'error') return 'work'

  if (input.hasComputer && input.sessions === 'loading') return 'loading'
  if (input.sessions === 'error') return 'work'
  if (input.sessionCount > 0) return 'work'

  if (input.projects === 'loading') return 'loading'
  if (input.projects === 'error') return 'work'
  if (input.projectCount > 0) return 'work'

  return 'onboarding'
}
