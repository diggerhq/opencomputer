#!/usr/bin/env node

import { readFileSync } from "node:fs";

import { runCommand, type GlobalOptions } from "./commands.js";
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

OpenComputer — build, test, and deploy agents as code

Usage:
  opencomputer login [--no-browser] [--force]
  opencomputer logout [--local]
  opencomputer whoami
  opencomputer billing
  opencomputer upgrade [max]
  opencomputer agents
  opencomputer init <directory|.>
  opencomputer template validate [directory] [--repository-url <url>] [--app-url <url>]
  opencomputer template build [directory] [--output <path>]
  opencomputer template deploy <repository-url> [--project-name <name>] [--directory <path>] [--refresh]
  opencomputer template clone <repository-url> --commit <sha> --project <id> [--directory <path>]
  opencomputer project clone <project-id> [--directory <path>]
  opencomputer push [<ref>]
  opencomputer link (--project <id|slug> | --create-project <name>)
  opencomputer doctor
  opencomputer deploy --watch [--project <id|slug> | --create-project <name>]
  opencomputer dev [--project <id|slug> | --create-project <name>]  (legacy alias)
  opencomputer session [prompt] [--agent <project-agent>] [--keep]
  opencomputer session create [prompt] [--agent <project-agent>] [--keep]
      [--memory <resource>=<documentId>[:read|read-write] | --memory <resource>]... [--create-document]
      --memory binds a document (read-write by default) or a collection; --create-document
      creates each bound document that does not exist yet; with --idempotency-key a retry
      returns the same session
  opencomputer session list [--status <status>] [--agent <agent-id>] [--external-reference <ref>]
      [--limit <1-100>] [--cursor <next-cursor>]
  opencomputer session inspect <session-id>
  opencomputer session attach <session-id>
  opencomputer session send <session-id> <prompt> [--keep]
  opencomputer session end <session-id>
  opencomputer session files [ls] <session-id>
      lists the files under the session's /workspace
  opencomputer session files download <session-id> <workspace-path> [dest]
  opencomputer session files download <session-id> --all [dest-dir]
      streams the versioned workspace file(s) directly to disk and
      verifies size and SHA-256 against the manifest before saving; "cp" is an alias
  opencomputer secrets set <name> --value-stdin [--environment development|production] [--agent <agent>|current]
  opencomputer secrets list [--environment development|production] [--agent <agent>|current]
  opencomputer secrets remove <name> [--environment development|production] [--agent <agent>|current]
  opencomputer env set <name> --value-stdin [--environment development|production] [--agent <agent>|current]
  opencomputer env list [--environment development|production] [--agent <agent>|current]
  opencomputer env remove <name> [--environment development|production] [--agent <agent>|current]
  opencomputer connection connect <gmail|calendar|drive|sheets|linear> [--alias <name>] [--no-wait]
  opencomputer connection reconnect <alias|connection-id> [--service <name>] [--no-wait]
  opencomputer connection list [--project <id|slug|current>]
  opencomputer connection status <alias|connection-id> [--service <name>]
  opencomputer connection attach <alias|connection-id> [--service <name>] [--project <id|slug|current>]
  opencomputer connection detach <alias|connection-id> [--service <name>] [--project <id|slug|current>]
  opencomputer connection grant <alias|connection-id> [--service <name>]
  opencomputer connection revoke <alias|connection-id> [--service <name>] [--everyone | --session <key> | --user <slack-user-id>]
  opencomputer connection grants
  opencomputer connection fetch <service> <path> [--method <m>] [--data <body>] [--header 'Name: value'] [--alias <name>]
  opencomputer connection remove <alias|connection-id> [--service <name>]
  opencomputer github status [--project <id|slug>]
  opencomputer github connect [--new | --connection <id|account>] [--environment development|production] [--project <id|slug>] [--no-wait]
  opencomputer model connect claude --code <code> [--token-stdin]
  opencomputer model connect codex --code <code>
      connects your Claude or ChatGPT plan to your organization's computer with the
      connect code from the dashboard (Computer → Agent); no login needed. claude runs
      \`claude setup-token\` (or reads its token from stdin with --token-stdin); codex
      opens a ChatGPT sign-in in your browser
  opencomputer model connect codex [--project <id|slug>]
  opencomputer model connect openrouter [--api-key-stdin] [--project <id|slug>]
  opencomputer model connect openai-compatible --base-url <url> [--api-key-stdin] [--project <id|slug>]
  opencomputer model list
  opencomputer model disconnect codex
      "models" and "model-access" are aliases of "model"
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
  opencomputer model-route set --project <id|slug> --connection <id> --model <model> [--agent <agent>] [--fallback fail|managed]
  opencomputer model-route list --project <id|slug>
  opencomputer model-route delete --project <id|slug> [--agent <agent>]
  opencomputer webhooks list [--environment development|production] [--agent <agent>|current]
  opencomputer webhooks create <name> [--environment development|production] [--agent <agent>|current]
  opencomputer webhooks enable <webhook-id> [--project <id|slug>]
  opencomputer webhooks disable <webhook-id> [--project <id|slug>]
  opencomputer webhooks rotate-token <webhook-id> [--project <id|slug>]
  opencomputer webhooks remove <webhook-id> [--project <id|slug>]
  opencomputer memory list [<resource>] [--environment development|production]
  opencomputer memory show <resource> <id> [--environment development|production]
  opencomputer memory create <resource> <id> --title <title> [--summary <text>] [--text-file <path>|--text-stdin] [--frozen]
  opencomputer memory edit <resource> <id> [--text-file <path>|--text-stdin] [--summary <text>]
  opencomputer memory freeze <resource> <id> [--environment development|production]
  opencomputer memory unfreeze <resource> <id> [--environment development|production]
  opencomputer memory export --out <dir> [--resource <id>] [--environment development|production]
  opencomputer memory remove <resource> <id> [--environment development|production]
  opencomputer database query <sql> [--environment development|production] [--parameter <json>]... [--project <id|slug>]
  opencomputer logs [--agent <agent>] [--session <session-id>] [--environment development|production] [--follow]
  opencomputer channels status [--agent <agent>] [--environment development|production]
  opencomputer sessions tail <session-id> [--after <cursor>] [--no-follow]
  opencomputer deploy [--alias development|production] [--watch]
  opencomputer run <agent> <prompt> [--keep]

Global options:
  --api-url <url>   OpenComputer API (default: https://app.opencomputer.dev)
  --api-key <key>   API key (or OPENCOMPUTER_API_KEY)
  --json            Print machine-readable output
  --idempotency-key <key>  Stable retry key for mutating commands
  --verbose         Print session events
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
  if (!args.length || takeFlag(args, "--help")) {
    help();
    return;
  }
  const globals: GlobalOptions = {
    apiUrl: takeOption(args, "--api-url"),
    apiKey: takeOption(args, "--api-key"),
    json: takeFlag(args, "--json"),
    verbose: takeFlag(args, "--verbose"),
    idempotencyKey: takeOption(args, "--idempotency-key"),
  };
  const command = args.shift();
  if (!command) {
    help();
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
