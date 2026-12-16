-- The Code.Storage repositories holding what an organization's computer
-- sessions learn, in the Agent Memory Repo format (MEMORY.md as the index,
-- one-line entries with [source: …] metadata, [[links]]). One per
-- organization (owner ''), shared by every session, and one per person
-- (owner: their Slack user id), loaded only in sessions they own. Every
-- session clones them, reads MEMORY.md and pushes after each edit.
CREATE TABLE memory_repositories (
  account_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, owner)
);
