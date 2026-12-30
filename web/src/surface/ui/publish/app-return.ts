/** The way back to a bot from Slack's Allow page, or from making its app on GitHub. `reason`: why it came to nothing. */
export type AppReturn = { from: 'slack' | 'github'; reason: string | null }

/** What the address says that was come back to. */
export function appReturn(): AppReturn | null {
  const q = new URLSearchParams(window.location.search)
  const from = (['slack', 'github'] as const).find((name) => q.has(name))
  return from ? { from, reason: q.get('reason') } : null
}

export function dropAppReturn() {
  const url = new URL(window.location.href)
  for (const name of ['slack', 'github', 'reason'])
    url.searchParams.delete(name)
  window.history.replaceState(
    window.history.state,
    '',
    url.pathname + url.search + url.hash,
  )
}
