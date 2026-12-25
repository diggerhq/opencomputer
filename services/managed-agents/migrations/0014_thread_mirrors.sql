-- Work 183: the organization's private mirror of each of its repositories on
-- Code.Storage, where the computer pushes each thread's snapshot after every
-- turn (refs/threads/<thread>). Recorded when first created, so the name a
-- mirror got is looked up, never derived again: a later naming convention
-- leaves existing mirrors where they are.
CREATE TABLE thread_mirrors (
  account_id TEXT NOT NULL,
  -- owner/name, lowercased, no .git
  full_name TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, full_name)
);
