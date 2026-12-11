// Work 168: rebuild D1 github_installation_orgs for every organization listed in a file (one id a
// line) from its Account object, which holds its GitHub installations. Idempotent: run it again
// and nothing changes. The Account object keeps the rows from then on.
//
//   BLUE_SESSION_INDEX_ADMIN_SECRET=… node scripts/backfill-github-installation-index.mjs <org-ids.txt>
import { readFile } from "node:fs/promises";

const endpoint = process.env.MANAGED_AGENTS_API_URL ?? "https://managedagents.opencomputer.dev";
const secret = process.env.BLUE_SESSION_INDEX_ADMIN_SECRET;
const input = process.argv[2];

if (!secret) throw new Error("BLUE_SESSION_INDEX_ADMIN_SECRET is required");
if (!input) throw new Error("usage: node scripts/backfill-github-installation-index.mjs <org-ids.txt>");

const accountIds = [
  ...new Set(
    (await readFile(input, "utf8"))
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter(Boolean),
  ),
];

let written = 0;
let removed = 0;
for (const [position, accountId] of accountIds.entries()) {
  if (!/^[A-Za-z0-9_-]+$/.test(accountId)) {
    throw new Error(`invalid account ID at line ${position + 1}`);
  }
  const url = new URL("/internal/github-installation-index/backfill", endpoint);
  url.searchParams.set("account_id", accountId);
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}` },
  });
  if (!response.ok) {
    throw new Error(`backfill failed for ${accountId} (${response.status})`);
  }
  const result = await response.json();
  written += result.written;
  removed += result.removed;
  console.log(`${position + 1}/${accountIds.length} ${accountId}: ${result.written} indexed, ${result.removed} removed`);
}

console.log(`indexed ${written} installations (${removed} stale rows removed) across ${accountIds.length} organizations`);
