// Where the setup paywall's route guard sends a page (serverless-agents-ws
// 169): an organization with no Pro or Max plan and no live trial can't use
// the app until it subscribes. Billing and Settings stay open (pay, switch organization, manage
// the account), and so does the model-access callback a setup step returns to.
// CI (work 168) is its own setup: GitHub and Max, no coding agent.
const ALWAYS_OPEN = ['/billing', '/settings', '/model-access/callback', '/ci']
// Home is the setup itself, for an organization with its computer.
const SETUP_PATHS = ['/', '/getting-started']

const under = (pathname: string, path: string) =>
  pathname === path || pathname.startsWith(`${path}/`)

/**
 * Where the paywall sends `pathname`, or null to let it through. With its
 * computer the organization pays in setup's last step before its first task;
 * without it (the rollout flag, work 052) there is no setup, so Billing's
 * plans.
 */
export function paywallRedirect(
  pathname: string,
  {
    needsPlan,
    computerEnabled,
  }: { needsPlan: boolean; computerEnabled: boolean },
): string | null {
  if (!needsPlan) return null
  if (ALWAYS_OPEN.some((path) => under(pathname, path))) return null
  if (computerEnabled) return SETUP_PATHS.includes(pathname) ? null : '/'
  return '/billing?from=paywall#plans'
}
