// D1 `github_installation_orgs` (migrations 0010, 0011): which organizations hold a GitHub App
// installation. A webhook names only the installation (`installation.id`); this finds who it is for:
// Org.acceptPull's fan-out (spec 40.9) and the CI router (work 168).
//
// The Account object's SQLite `github_installations` is the source of truth. The Account object
// reconciles its rows here whenever it binds an installation or finds one gone (account-do.ts
// `indexGitHubInstallations`), and an operator runs the same pass for every account once
// (scripts/backfill-github-installation-index.mjs) for the installations bound before this.
//
// Invariants:
// - After a reconcile, an account's rows are exactly its installations that are not deleted.
// - A reconcile never touches another account's rows: one installation may be bound by more than
//   one organization (each Account object holds its own row of it).

export interface IndexedInstallation {
  githubInstallationId: number;
  /** The Account object's id of it (`ghi_…`). */
  installationId: string;
}

export interface InstallationHolder {
  accountId: string;
  installationId: string;
}

/** Make the account's rows exactly `rows`. Returns how many were written and removed. */
export async function reconcileInstallationIndex(
  db: D1Database,
  accountId: string,
  rows: IndexedInstallation[],
): Promise<{ written: number; removed: number }> {
  const { results } = await db
    .prepare("SELECT github_installation_id FROM github_installation_orgs WHERE account_id = ?")
    .bind(accountId)
    .all<{ github_installation_id: number }>();
  const keep = new Set(rows.map((row) => row.githubInstallationId));
  const stale = (results ?? []).map((row) => Number(row.github_installation_id)).filter((id) => !keep.has(id));
  const statements = [
    ...stale.map((id) =>
      db.prepare("DELETE FROM github_installation_orgs WHERE github_installation_id = ? AND account_id = ?").bind(id, accountId),
    ),
    ...rows.map((row) =>
      db
        .prepare("INSERT OR REPLACE INTO github_installation_orgs (github_installation_id, account_id, installation_id) VALUES (?, ?, ?)")
        .bind(row.githubInstallationId, accountId, row.installationId),
    ),
  ];
  for (let offset = 0; offset < statements.length; offset += 50) await db.batch(statements.slice(offset, offset + 50));
  return { written: rows.length, removed: stale.length };
}

/** Who holds the installation, ordered by account id (so a choice among them is the same every time). */
export async function holdersOf(db: D1Database, githubInstallationId: number): Promise<InstallationHolder[]> {
  const { results } = await db
    .prepare("SELECT account_id, installation_id FROM github_installation_orgs WHERE github_installation_id = ? ORDER BY account_id")
    .bind(githubInstallationId)
    .all<{ account_id: string; installation_id: string }>();
  return (results ?? []).map((row) => ({ accountId: row.account_id, installationId: row.installation_id }));
}
