-- Burst machine minutes (serverless-agents-ws work 224 step 6): one row per report from a burst machine's Computer,
-- whole minutes of one awake period. What the monthly machine cap reads (machine_usage.ts).
CREATE TABLE IF NOT EXISTS machine_usage (
  org_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  woke_at INTEGER NOT NULL,
  from_minute INTEGER NOT NULL,
  to_minute INTEGER NOT NULL,
  month TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, machine_id, woke_at, from_minute)
);
CREATE INDEX IF NOT EXISTS machine_usage_org_month ON machine_usage (org_id, month);
