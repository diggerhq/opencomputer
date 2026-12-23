-- Work 168 (CI runners): github_installation_orgs is now every GitHub App
-- installation an organization holds, kept by the Account object (its SQLite
-- `github_installations` is the source of truth) whenever it binds an
-- installation or finds one gone, and rebuilt per account by
-- POST /internal/github-installation-index/backfill. A `workflow_job` webhook
-- names only the installation; this finds the organization. The Account
-- object reconciles one account's rows at a time, so it reads them by account.
CREATE INDEX IF NOT EXISTS github_installation_orgs_account ON github_installation_orgs (account_id);
