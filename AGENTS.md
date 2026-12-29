# OpenComputer

This file is the **durable starting point for agents** working in this
repository: what it owns, where each part lives, which contracts cross
components, and the hard rules. It is a map, not a runbook: commands, env vars
and rollout details live in each component's own `AGENTS.md` or `README.md` and
in its CI workflow.

## What this repository is

Two products share it:

- **Computer**, the main product: a coding agent people work with in Slack,
  the web app, the desktop app, the phone app and `opc`. Each organization gets
  its own machine (hosted, or self-hosted on one VM); each thread runs Claude
  Code, Codex or OpenCode in a rootless Podman container on it.
- **Serverless agents** (being removed): agent projects run by
  `services/managed-agents`. The client side (`@opencomputer/agent`,
  `@opencomputer/react`, `create-start`, the CLI's project commands and the
  SDK's `/agents`) was removed; removing the backend is pending. Computer's
  thread schedules live in the Computer org actor and stay.

The Go sandbox platform (control plane, worker, in-VM agent, `proto/`,
`internal/`) was deleted on 2026-11-09. Anything that still names it
(`opensandbox`, `osb_`, sandboxes, checkpoints) is history, not a part to
extend.

Design notes live outside this repository, in the knowledge repository
(`diggerhq/serverless-agents-ws`); code comments cite them as "work NNN".
Production deploys live in the private `diggerhq/opencomputer-deploy`: it
builds commits of `main` and deploys them, so merging to `main` is releasing.
This repository holds no deploy workflow and no deploy secret.

## Source map

| Path | Product | What it is |
|---|---|---|
| `computer/` | Computer | Gateway, host agent and runner (TypeScript, own `AGENTS.md`); the session image and VM provisioning under `deploy/`; `modelproxy/`, `telemetry/`; `schema/session-api.v1.json`, the sessions' part of the public Computer API |
| `services/managed-agents/` | both | The backend Workers and Durable Objects. `src/actors/` and `src/http/` are Computer (org, threads, hosts, Slack); `src/edge/`, `src/platform/`, `src/runtime/`, `src/microvm/`, `src/workerd-runtime/` are serverless agents |
| `cloudflare-workers/api-edge/` | both | The public edge: auth (WorkOS, API keys, app devices), billing (Autumn), the D1 schema and migrations, the API proxy into managed-agents, and hosting of the web app |
| `cloudflare-workers/log-tail/` | both | Tail Worker that forwards every Worker's logs to Axiom and Sazabi |
| `web/` | both | The web app. `src/surface/` is Computer's work surface (also bundled for desktop and mobile); `src/managed-agents/` holds Computer's landing, setup and connections pages (the serverless agents dashboard was removed); `src/pages/` holds account pages (billing, API keys, settings, CI) |
| `desktop/` | Computer | Electron shell around the surface's desktop bundle |
| `mobile/` | Computer | Capacitor shell (iOS, Android) around the same bundle |
| `opc/` | Computer | Rust terminal client of the Computer API (own `AGENTS.md`, own `docs/`) |
| `selfhost/` | Computer | One-VM self-hosting: the gateway under Miniflare (`gateway/`), host install, and `CONTRACT.md` between them |
| `cli/` | Computer | The `opencomputer` CLI (`@opencomputer/cli`): sign-in, billing, connections, Computer memory and model access |
| `sdks/typescript/` | Computer | `@opencomputer/sdk`: `/computer` (Computer client) |
| `docs/` | both | The public docs site (Fumadocs, static export; `docs.json` is the nav; see `docs/README.md`): `slack/`, `self-hosting/`, `api/` |
| `sdks/python/` | none | Deprecated client of the deleted sandbox platform; no further releases |
| `.agents/` | | Older in-repo design and work notes; new ones go to the knowledge repository |

Most components have a CI workflow in `.github/workflows/` named after them
and filtered to their paths; `cli/` uses
`publish-opencomputer-packages.yml`, and `log-tail` has none. The checks
a component's CI runs are the checks to run before pushing a change to it.

## Contracts across components

These have a reader on the other side of a process, a network or a release.
Change both sides together, or keep the old shape readable:

- **Computer protocols**: `computer/src/protocol*.ts` (gateway, host, runner)
  and the backend's hand-written port of the gateway side in
  `services/managed-agents/src/host-protocol/`. A test holds its version
  numbers to the one in `computer/src/protocol.ts`; the
  frames' shapes it does not check. From protocol 9 there is one source,
  `computer/contracts/host/`, which managed-agents imports. A host-only
  capability belongs in `frames.ts` and must be advertised before use.
  A journal refusal stops replay of that version and never advances the ACK.
  Editing `computer/contracts/host/shapes.ts`, `computer/src/protocol*.ts`
  or `ipc.ts`, a comment included, stops every running turn at rollout
  (`runnerWire`, `computer/src/host/release.ts`). A host's websocket outlives a managed-agents deploy, so the
  backend must read what an older host sends.
- **One source, imported**: the org mutation table and `derive.ts` are the
  SDK's (`sdks/typescript/src/computer/`), the review schema is
  `sdks/typescript/schema/`; managed-agents imports them. The principal and
  the key scopes are `services/managed-agents/src/auth/`; api-edge imports
  them. A Worker that imports a new path outside its directory needs it in
  its CI workflow's `paths`, in `selfhost/gateway/Dockerfile` and the lists
  that file names, and in the `paths` of its deployable in opencomputer-deploy.
- **Copies CI checks**: `computer/` ships alone, so it keeps byte-equal copies
  of the mutation table (`src/runner/mutation-table.ts`) and the review schema
  (`schema/review.v1.json`).
- **The session fold** is written twice, `computer/src/api/fold.ts` and
  `services/managed-agents/src/actors/session-log/fold.ts`; both run
  `computer/schema/fold-vectors.json`.
- **The Computer API**: `opc/schema/computer-api.v1.json`, the published schema,
  emitted by `npm run gen:api-schema` in managed-agents from its route table
  (`src/http/api/route-table.ts`), its `/work` shapes (`work-operations.ts`) and
  `computer/schema/session-api.v1.json`; `npm run check` there compares it.
- **The Computer API's routes and scopes**: one table,
  `services/managed-agents/src/http/api/route-table.ts`. api-edge forwards
  every `/api/managed-agents/computer/*` call as it came; a route is served
  once it is a row there, and nothing off the table answers the API surface.
  **Roll back api-edge first**: managed-agents below fb8f760e4 (#1677) has no
  such gate, and an edge that forwards everything would reach its other
  `/v1/computer/*` handlers with keys and app tokens.
- **D1 schema**: api-edge migrations deploy automatically only when they add
  schema; anything else is applied by hand. Existing databases never receive
  `schema-snapshots/current_schema.sql`, which is only for a fresh database.
- **Published packages**: the CLI, `@opencomputer/sdk`, `@opencomputer/agent`,
  `@opencomputer/react`, `opc` releases (`opc-v*` tags, never `v*`). Users
  script against them; prefer preserving behaviour over rearranging internals.
- **Deploy inputs**: `opencomputer-deploy` builds from paths of this
  repository; moving a component's files can silently stop its deploys.

## Hard rules

**Production databases are effectively read-only.** This covers anything that
reaches production data: the D1 databases of api-edge and managed-agents,
Durable Object storage, and any other store holding customer data.

- **Modifying statements** (`INSERT`, `UPDATE`, `DELETE` with `WHERE`, manual
  migrations, scripts that write): **explicit per-statement approval** from the
  person. Show the exact statement, ask, wait. An earlier "go ahead" does not
  carry over to a different statement, and blanket approvals are not accepted.
- **Destructive statements** (`DROP`, schema-changing `ALTER`, unbounded
  `DELETE` or `UPDATE`, anything bulk that one inverse statement cannot undo):
  **refuse outright.** Ask the person to insist across several turns, with
  explicit acknowledgement of what will be lost. An emergency is not a reason
  to shortcut this.

Local and development databases are exempt. Read-only queries against
production are fine.

**`cloudflare-workers/api-edge/wrangler.toml` points at production.** Personal
development `wrangler` commands pass a development config; never deploy from a
task that did not name and authorize the exact production target.

**NEVER force push.** `git push --force`, `git push -f`, and
`git push --force-with-lease` are forbidden. No exceptions. Make a new commit
instead.

**NEVER push to main.** Always create a feature branch and open a pull request.
Direct pushes to `main` are not allowed in this repo. The one exception is the
watchdog workflow (`.github/workflows/watchdog.yml`), which reverts what landed
since it was started when production goes down.

**Branch naming.** Prefix branches by intent: `feat/<kebab-name>` for new
functionality, `fix/<kebab-name>` for bug fixes, `docs/<kebab-name>` for
docs-only changes. These are the dominant patterns on `origin` and should be
preferred for any new branch. Don't use personal-initials prefixes (`ig/...`,
etc.) — they make it harder for others to find in-flight work by topic.

**Confirm pushes, with one exception.** Pushing to a branch the agent itself
just created in this session does not require a fresh confirmation each time
once the initial push is authorized. Pushing to any branch that existed before
the session — or that anyone else may have touched — needs explicit
confirmation every time. When in doubt, confirm.

**Published packages are version-gated.** `@opencomputer/sdk` and the other
npm packages publish only when their `package.json` version changes, so a
change under `sdks/typescript/` (or another published package) bumps
`package.json` **and** syncs `package-lock.json` in the same pull request;
otherwise it never ships. One bump per pull request, relative to the
last-published version.

**User-facing docs describe the product, not the implementation.** Files
under `docs/` (and `opc/docs/`) are read by customers: no roadmap labels,
internal names, build artifacts or "for backwards compatibility" rationale.
Describe observable behaviour in the user's vocabulary. Internal context goes
in the knowledge repository, commit messages and code comments. A docs page
not wired into `docs.json` is invisible.

**No behaviour change in a refactor.** Move code in one pull request and
change behaviour in another, so each can be reviewed on its own.

## Tests

The default is no test. Adding one is a design decision, weighed like adding
a dependency or a service: every later change has to read it, run it and keep
it passing, so it has to be worth that.

Only two kinds of code get tests:

- **Library-like code with a contract** that other code relies on: parsers,
  serializers, wire and protocol formats, state machines, the isolation
  boundary.
- **Significant business logic**, where a mistake costs money, access or
  data: billing and metering, auth and permissions, persistence.

Everything else ships without tests: UI, copy, handlers, routing, glue,
wiring, configuration, scripts. A bug fix is not a reason for a test on its
own; it gets one only if the code it fixes is one of those two kinds.

A pull request that adds a test file says why that code needs one. Deleting
a test outside those two kinds needs no reason.

## Maintenance rule for this file

Update `AGENTS.md` when the repository's **shape, ownership boundaries, hard
rules, or cross-component contracts** change: a component added, moved or
deleted, a new copy of a contract, a new rule.

Do **not** update it for feature status, exact commands or flags, env var
inventories, or rollout details. Those belong in the component's own
`AGENTS.md` or `README.md`, or in the knowledge repository.
