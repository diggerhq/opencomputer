# @opencomputer/cli

The agent-focused OpenComputer CLI creates and deploys cloud agent projects.

```bash
npx @opencomputer/cli init my-agent
cd my-agent
npm install
npx --package @opencomputer/cli opencomputer login
npx --package @opencomputer/cli opencomputer link --project <id-or-slug>
```

Agent definitions live under `opencomputer/agents/`. The default initializer
creates one hello-world agent and no browser application.

Watch source and deploy changes to Development (Cloud):

```bash
npm run deploy -- --watch
```

`opencomputer link --project <id|slug>` links an existing project;
`opencomputer link --create-project <name>` creates and links one. Later
commands reuse that local binding without prompting. An unlinked command fails
with the exact link command needed to proceed. `opencomputer doctor` and
`opencomputer deploy` print the project they resolved and the cloud id each
local agent deploys as before acting. Compiled bundles are cached under
`node_modules/.cache/opencomputer/`, never inside `opencomputer/`.

The production cloud API (`https://app.opencomputer.dev`) is the default.
Override it only with `--api-url` or `OPENCOMPUTER_API_URL`.

The command prints the cloud dashboard URL. It does not start a local agent
server or a browser application. A colocated web application can use a
separate command such as `npm run dev:web` and be deployed independently.

Deploy the same agent source when it is ready:

```bash
opencomputer deploy --alias production
opencomputer run hello-world "Say hello"
```

The CLI calls the public OpenComputer API and uses OpenComputer authentication.
It does not require a separate backend account, key, or CLI.

## Connect a Claude or ChatGPT plan to your computer

The dashboard (Computer → Agent) shows one command per plan, with a connect
code (like `oc_7KQM2XP94HTRWN3F`) that works once and lasts 10 minutes. Run it anywhere; it needs no
OpenComputer login:

```bash
npx -y @opencomputer/cli@latest model connect claude --code <code>
npx -y @opencomputer/cli@latest model connect codex --code <code>
```

`claude` runs `claude setup-token` (through `npx -y @anthropic-ai/claude-code`
when Claude Code is not installed): sign in, and the CLI reads the token it
prints and sends it with the code. On macOS and Linux the TUI runs under
`script` so the CLI can read what it draws; elsewhere you paste the token when
asked. To supply the token yourself, pipe it in:
`printf %s "$TOKEN" | npx -y @opencomputer/cli@latest model connect claude --code <code> --token-stdin`.

`codex` opens a ChatGPT sign-in in your browser. Each connect is its own
sign-in; it never reads or reuses `~/.codex/auth.json`, so your own Codex CLI
stays signed in.

Neither command prints or stores the credential. A rejected credential leaves
the code usable; run the command again. `--json` prints the API's answer.
`model` also answers to `models` and `model-access`.

## Agent webhooks

Create an environment-scoped webhook that starts a fresh session for the
selected agent. The bearer token is displayed only when created or rotated:

```bash
opencomputer webhooks create daily-hygiene --agent current --environment production
opencomputer webhooks list --agent current --environment production
opencomputer webhooks disable <webhook-id>
opencomputer webhooks rotate-token <webhook-id>
opencomputer webhooks remove <webhook-id>
```

Invoke the URL with a JSON object containing `text`, `payload`, or both. The
structured payload is available to agent code as `input.payload`.

## Memory

Manage the documents a project's memory resources hold, per environment.
Every command resolves the linked project; `--environment` defaults to
development. `list` without a resource shows the environment's resources,
including ones no active deployment declares any more but that still hold
documents. `list` and `show` print the management API's fields with `--json`:

```bash
opencomputer memory list --environment development       # resources, declared or not
opencomputer memory create requirements workshop --title "Workshop requirements"
opencomputer memory list requirements --environment development
opencomputer memory show requirements workshop --json
opencomputer memory edit requirements workshop          # opens $EDITOR, saves conditionally
opencomputer memory freeze requirements workshop        # agentWrites: disabled
opencomputer memory unfreeze requirements workshop
opencomputer memory export --out ./memory               # <out>/<resource>/<id>.json
opencomputer memory remove requirements workshop
```

`edit` replaces the text with the revision it read. Any save that does not
succeed, whether the document changed meanwhile, the text is over the limit
or the API was unreachable, exits non-zero and keeps your edited text in a
temporary file whose path the error prints; save it again with
`--text-file <path>`. Pass `--text-file` or `--text-stdin` to `create` and
`edit` to supply text without an editor.

## Secrets and managed egress

Secret values are accepted only from standard input with `--value-stdin`.
They are write-only: list output contains names, scope, environment, and
allowed origins, never values or command-line arguments.

During development, `opencomputer doctor` checks names referenced by
`useSecret()` against `opencomputer/.env.example` and the ignored
`opencomputer/.env.local`. Upload values explicitly with `secrets set`; the CLI
infers and enforces origins declared by `defineConnection()`.

```bash
# Project-level development secret. Allowed origins are inferred from code.
printf %s "$GITHUB_TOKEN" | opencomputer secrets set GITHUB_TOKEN --value-stdin

# Agent-level production override.
printf %s "$GITHUB_TOKEN" | opencomputer secrets set GITHUB_TOKEN --value-stdin \
  --agent current \
  --environment production

opencomputer secrets list --environment development
opencomputer secrets remove GITHUB_TOKEN --environment development
```

For values that agent code and commands must read directly from the process
environment, use encrypted agent runtime variables. They require no source
declaration and apply to newly started runtimes:

```bash
printf %s "$DATABASE_URL" | opencomputer env set DATABASE_URL --value-stdin
printf %s "$DATABASE_URL" | opencomputer env set DATABASE_URL --value-stdin --agent current --environment production
opencomputer env list --environment development
opencomputer env remove DATABASE_URL --environment development
```

Agent code declares secret-backed destinations with `defineConnection()` and
`useSecret()`. Requests use the managed gateway, which
injects a secret only for the declared origin, path, method, agent, and
environment. The plaintext secret is not added to the deployment or runtime.

## Logs

Read runtime stdout/stderr and managed-egress events from the public
OpenComputer API:

```bash
opencomputer logs
opencomputer logs --agent my-agent --environment development --follow
opencomputer logs --session <session-id> --json
```

Use `opencomputer sessions tail <session-id> --json` for durable NDJSON session
events. All commands accept `--json`; mutations accept
`--idempotency-key <stable-retry-key>`. Run
`opencomputer doctor --json` for the sub-second local pre-deploy scan.

## Billing and credits

New organizations start on prepaid credits. `opencomputer run` prints the
remaining balance after each run (a `credits` block under `--json`, with
`warning: "low_credits"` when the balance is running low), and
`opencomputer billing` shows the plan table:

```bash
opencomputer billing
opencomputer upgrade       # prints the checkout link for Pro ($200/mo)
```

When credits are exhausted every command fails with HTTP `402` and a structured
`insufficient_credits` error whose `hint` and `details.upgradeUrl` point at
checkout for Pro ($200/mo). Agents driving the CLI should stop, relay that link to
the user, and resume once billing is sorted rather than retrying.

On work-minute pricing (the trial and the $20 / $200 plans) the `402` also
carries `details.haltReason` (`trial_days`, `trial_minutes`, `trial_tokens`,
`credits_empty`, `payment`, `lapsed`); its `hint` says why in words to relay to
the user, and the link is the Billing page. Before a stop, `run` prints a
warning line instead of the balance, and the `--json` `credits` block carries
`billingWarning` (`trial_minutes`, `trial_days`, `trial_tokens`,
`allowance_80`, `credits_low`, `payment_failed`).
