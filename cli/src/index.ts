#!/usr/bin/env node

import { readFileSync } from "node:fs";

import { runCommand, type GlobalOptions } from "./commands.js";
import { runCompletion } from "./completion.js";
import { structuredError } from "./errors.js";

const VERSION = String(
  (
    JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: unknown }
  ).version,
);

const BANNER = String.raw`   ____                   ______                            __
  / __ \____  ___  ____  / ____/___  ____ ___  ____  __  / /____  _____
 / / / / __ \/ _ \/ __ \/ /   / __ \/ __  __ \/ __ \/ / / / __ \/ ___/
/ /_/ / /_/ /  __/ / / / /___/ /_/ / / / / / / /_/ / /_/ / /_/ / /
\____/ .___/\___/_/ /_/\____/\____/_/ /_/ /_/ .___/\__,_/\____/_/
    /_/                                      /_/`;

function takeOption(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  args.splice(index, 2);
  return value;
}

function takeFlag(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function help(): void {
  process.stdout.write(`${BANNER}

OpenComputer — your organization's computer from the command line

Usage:
  opencomputer login [--no-browser] [--force]
  opencomputer logout [--local]
  opencomputer whoami
  opencomputer billing
  opencomputer upgrade [max]
  opencomputer connection connect <gmail|calendar|drive|sheets|linear> [--alias <name>] [--no-wait]
  opencomputer connection reconnect <alias|connection-id> [--service <name>] [--no-wait]
  opencomputer connection list
  opencomputer connection status <alias|connection-id> [--service <name>]
  opencomputer connection grant <alias|connection-id> [--service <name>]
  opencomputer connection revoke <alias|connection-id> [--service <name>] [--everyone | --session <key> | --user <slack-user-id>]
  opencomputer connection grants
  opencomputer connection fetch <service> <path> [--method <m>] [--data <body>] [--header 'Name: value'] [--alias <name>]
  opencomputer connection remove <alias|connection-id> [--service <name>]
  opencomputer model connect claude --code <code> [--token-stdin]
  opencomputer model connect codex --code <code> [--no-browser]
      connects your Claude or ChatGPT plan to your organization's computer with the
      connect code from the dashboard (Computer → Agent); no login needed. claude runs
      \`claude setup-token\` (or reads its token from stdin with --token-stdin); codex
      opens ChatGPT in your browser. Use --no-browser to print the sign-in URL instead.
  opencomputer computer memory clone [--directory <path>]
  opencomputer computer memory remote
      the organization's memory: what its computer sessions learned, one
      repository every session reads and pushes to. clone (into ./memory by default)
      sets git up to fetch a fresh one-hour credential itself, so pull and push just work
  opencomputer computer model-fallbacks list
  opencomputer computer model-fallbacks add --provider anthropic|openai [--kind api_key|subscription] [--label <name>] [--value-stdin]
  opencomputer computer model-fallbacks move <id> --to <position>
  opencomputer computer model-fallbacks rename <id> --label <name>
  opencomputer computer model-fallbacks remove <id>
      the organization's fallbacks, in order: members without their own subscription
      run on the first healthy one. A subscription is a \`claude setup-token\` token
      (anthropic only). Admins only; values are read hidden and only the last four is shown
  opencomputer computer model-key show
  opencomputer computer model-key set --provider anthropic|openai [--value-stdin]
  opencomputer computer model-key remove --provider anthropic|openai
      the organization's API keys members without their own subscription run on:
      anthropic for Claude Code threads, openai for Codex threads. Admins only;
      the key is read hidden (or piped with --value-stdin) and only its last four is shown
  opencomputer completion bash|zsh|fish
      print a shell completion script; no API key needed

Global options:
  --api-url <url>   OpenComputer API (default: https://app.opencomputer.dev)
  --api-key <key>   API key (or OPENCOMPUTER_API_KEY)
  --json            Print machine-readable output
  --idempotency-key <key>  Stable retry key for mutating commands
  --help            Show this help
  --version         Show the CLI version
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (takeFlag(args, "--version")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  // Offline: no API client, no key. `completion --help` is this command's
  // usage, not the full CLI help.
  if (args[0] === "completion") {
    runCompletion(args.slice(1));
    return;
  }
  if (!args.length || takeFlag(args, "--help")) {
    help();
    return;
  }
  const globals: GlobalOptions = {
    apiUrl: takeOption(args, "--api-url"),
    apiKey: takeOption(args, "--api-key"),
    json: takeFlag(args, "--json"),
    idempotencyKey: takeOption(args, "--idempotency-key"),
  };
  const command = args.shift();
  if (!command) {
    help();
    return;
  }
  if (command === "completion") {
    runCompletion(args);
    return;
  }
  await runCommand(command, args, globals);
}

main().catch((error: unknown) => {
  const failure = structuredError(error);
  if (process.argv.includes("--json")) {
    process.stderr.write(`${JSON.stringify({ error: failure })}\n`);
  } else {
    process.stderr.write(
      `opencomputer: ${failure.message}\n${failure.hint ? `fix: ${failure.hint}\n` : ""}`,
    );
  }
  process.exitCode = 1;
});
