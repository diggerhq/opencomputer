export function githubInstallationSettingsUrl(connection: {
  accountLogin: string
  accountType: string
  githubInstallationId: number
}) {
  const installation = encodeURIComponent(
    String(connection.githubInstallationId),
  )
  if (connection.accountType.toLowerCase() === 'organization') {
    return `https://github.com/organizations/${encodeURIComponent(connection.accountLogin)}/settings/installations/${installation}`
  }
  return `https://github.com/settings/installations/${installation}`
}
