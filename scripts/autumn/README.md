# Autumn billing catalog

This directory defines the Autumn features and plans used to bill serverless
agent sessions. It contains no environment credentials.

The catalog is a complete declaration of the shared Autumn environment. It
preserves the existing standalone-sandbox compute, browser, disk, concurrency,
base-credit, model-spend, and top-up resources, and adds the fixed 2 GB / 1 vCPU
agent runtime meter plus the Pro and Max plans. Even when a rollout changes
only agent-session billing, existing resources must remain declared so the CLI
does not propose deleting or archiving them.

The catalog is written for atmn 2: `autumn.config.ts` wires together
`features.ts`, `plans.ts` and `rewards.ts`. atmn 1.x can no longer read
Autumn's API, so don't downgrade.

`atmn push` without `--yes` only previews: it prints the diff against the live
catalog and applies nothing. Always preview first and check the diff lists
only what you meant to change.

```sh
npm ci
AUTUMN_SECRET_KEY=<sandbox-key> npm run preview:sandbox   # sandbox diff
AUTUMN_PROD_SECRET_KEY=<production-key> npm run preview:prod
AUTUMN_PROD_SECRET_KEY=<production-key> npm run push:prod  # applies
```

The production key needs the `organisation:read` scope (the billing key has
it). To refresh these files from the live catalog, run `npm run pull:prod`;
it overwrites them, so commit first and review the diff.

After pushing a sandbox catalog, configure the API edge with the same sandbox
key and the signing secret for a webhook targeting `/webhooks/autumn`. The
deployed API edge uses the production key under its runtime secret name
`AUTUMN_SECRET_KEY`.
