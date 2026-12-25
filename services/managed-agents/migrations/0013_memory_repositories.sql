-- The Code.Storage repository holding what an organization's computer
-- sessions learn, in the Agent Memory Repo format (MEMORY.md as the index,
-- one-line entries with [source: …] metadata, [[links]]). One per
-- organization, shared by every session: each clones it, reads MEMORY.md and
-- pushes after each edit.
CREATE TABLE memory_repositories (
  account_id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
