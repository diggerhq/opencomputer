-- When the billing projection first saw the org on a paid plan (Pro or Max),
-- unix seconds; never cleared. The Max first-month offer (`max_first_month`,
-- serverless-agents-ws 169) is only for orgs that never paid, and nothing else
-- in D1 remembers a paid plan once it has ended. Stamped by every projection
-- that sees a paid plan, so current subscribers get it on their next one.
-- Purely additive.
ALTER TABLE orgs ADD COLUMN paid_plan_at INTEGER;
