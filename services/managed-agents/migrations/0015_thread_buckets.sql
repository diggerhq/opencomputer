-- Work 183: each organization's Tigris bucket for its threads' history (the
-- Claude transcript and the thread's head), recorded once made so its name is
-- looked up, never derived again.
CREATE TABLE IF NOT EXISTS thread_buckets (
  account_id TEXT PRIMARY KEY,
  bucket TEXT NOT NULL,
  created_at TEXT NOT NULL
);
