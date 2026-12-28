-- CI overflow (serverless-agents-ws work 168): one row per GitHub Actions job
-- that ran on a cloud overflow runner because the org's computer was full.
-- Written by /internal/ci-usage when the job ends; the month's SUM(cost_usd)
-- is what the org's monthly overflow cap is checked against before a launch.
-- Autumn (ci_overflow_minutes) holds the charge; this is the cap's ledger.
-- Purely additive.
CREATE TABLE IF NOT EXISTS ci_overflow_usage (
  org_id      TEXT NOT NULL,
  job_id      INTEGER NOT NULL,   -- GitHub workflow_job id
  month       TEXT NOT NULL,      -- 'YYYY-MM' (UTC) of started_at
  size        TEXT NOT NULL,      -- '2x8' | '4x16' | '8x32'
  region      TEXT,
  instance_id TEXT NOT NULL,
  started_at  INTEGER NOT NULL,   -- unix seconds
  ended_at    INTEGER NOT NULL,   -- unix seconds
  minutes     INTEGER NOT NULL,   -- whole minutes, rounded up
  units       INTEGER NOT NULL,   -- minutes x (vCPU / 2): the ci_overflow_minutes tracked
  cost_usd    REAL NOT NULL,      -- units x $0.0012
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (org_id, job_id)
);

CREATE INDEX IF NOT EXISTS ci_overflow_usage_month ON ci_overflow_usage (org_id, month);
