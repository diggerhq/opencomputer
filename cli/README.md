# @opencomputer/cli

The OpenComputer CLI: your organization's computer from the command line.

```bash
npx --package @opencomputer/cli opencomputer login
npx --package @opencomputer/cli opencomputer whoami
```

The production cloud API (`https://app.opencomputer.dev`) is the default.
Override it only with `--api-url` or `OPENCOMPUTER_API_URL`. All commands
accept `--json`; mutations accept `--idempotency-key <stable-retry-key>`.
Run `opencomputer --help` for every command.

## Shell completions

```bash
opencomputer completion zsh  > "${fpath[1]}/_opencomputer"
opencomputer completion bash > ~/.local/share/bash-completion/completions/opencomputer
opencomputer completion fish > ~/.config/fish/completions/opencomputer.fish
```

## Connected accounts

Connect Google (Gmail, Calendar, Drive, Sheets) and Linear accounts, then grant
them to the computer. The CLI prints a link for the account's owner to open;
the token is minted and refreshed server-side and never passes through here.

```bash
opencomputer connection connect gmail --alias work
opencomputer connection list
opencomputer connection grant work
opencomputer connection grants
opencomputer connection fetch linear /graphql --data '{"query":"{ viewer { name } }"}'
```

## Memory

`opencomputer computer memory clone` clones the organization's memory
repository (what its computer sessions learned) into `./memory`, with git set
up to fetch a fresh one-hour credential itself.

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

`codex` opens a ChatGPT sign-in in your browser. Add `--no-browser` to print
the sign-in URL instead. Leave the command running and open the URL in any
browser on the same computer.

Each connect is its own
sign-in; it never reads or reuses `~/.codex/auth.json`, so your own Codex CLI
stays signed in.

Neither command prints or stores the credential. A rejected credential leaves
the code usable; run the command again. `--json` prints the API's answer.
`model` also answers to `models` and `model-access`.

## Billing and credits

`opencomputer billing` shows the organization's plan and balance:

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
the user, and the link is the Billing page.
