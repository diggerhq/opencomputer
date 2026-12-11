-- The CI overflow runner's MicroVM images, built by the platform (work 168 PR 5,
-- src/ci-overflow/images.ts): per region and tier, the newest build asked for
-- (hash, version, state) and the last SUCCESSFUL version, the one the launcher runs.
CREATE TABLE ci_runner_images (
  region TEXT NOT NULL,
  tier TEXT NOT NULL,
  hash TEXT NOT NULL,
  image_arn TEXT NOT NULL,
  image_version TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  active_version TEXT,
  active_hash TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (region, tier)
);
