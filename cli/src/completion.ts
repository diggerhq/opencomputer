/**
 * `opencomputer completion bash|zsh|fish`: print a completion script for the
 * real CLI tree parsed in `index.ts` and `commands.ts`. Offline; no API key.
 */

import { SERVICE_CONNECTIONS } from "./commands.js";
import { ORG_KEY_PROVIDERS } from "./computer-model-key.js";

export const COMPLETION_SHELLS = ["bash", "zsh", "fish"] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

export const COMPLETION_USAGE = `Usage:
  opencomputer completion bash|zsh|fish

Print a shell completion script. No API key is required.

  opencomputer completion zsh  > "\${fpath[1]}/_opencomputer"
  opencomputer completion bash > ~/.local/share/bash-completion/completions/opencomputer
  opencomputer completion fish > ~/.config/fish/completions/opencomputer.fish
`;

type FlagSpec = {
  name: string;
  /** Closed set of values. Empty array: a free-form value. Omit for a switch. */
  values?: readonly string[];
};

type CommandNode = {
  commands?: Record<string, CommandNode>;
  args?: readonly string[];
  flags?: readonly FlagSpec[];
};

type Frame = {
  path: string;
  commands: string[];
  args: string[];
  flags: FlagSpec[];
};

const VALUE_GLOBAL: FlagSpec[] = [
  { name: "--api-url", values: [] },
  { name: "--api-key", values: [] },
  { name: "--idempotency-key", values: [] },
];

const SWITCH_GLOBAL: FlagSpec[] = [
  { name: "--json" },
  { name: "--help" },
  { name: "--version" },
];

const GLOBAL_FLAGS: FlagSpec[] = [...VALUE_GLOBAL, ...SWITCH_GLOBAL];
const GLOBAL_FLAG_NAMES = new Set(GLOBAL_FLAGS.map((flag) => flag.name));

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const;

function withGlobals(partial: CommandNode): CommandNode {
  return {
    ...partial,
    flags: [...(partial.flags ?? []), ...GLOBAL_FLAGS],
  };
}

function commandTree(): CommandNode {
  const services = SERVICE_CONNECTIONS;
  const providers = ORG_KEY_PROVIDERS;
  const serviceFlag: FlagSpec = { name: "--service", values: services };
  const aliasFlag: FlagSpec = { name: "--alias", values: [] };
  const labelFlag: FlagSpec = { name: "--label", values: [] };
  const providerFlag: FlagSpec = { name: "--provider", values: providers };
  const noWait: FlagSpec = { name: "--no-wait" };

  const connectFlags: FlagSpec[] = [
    aliasFlag,
    { name: "--label", values: [] },
    noWait,
  ];
  const connect = withGlobals({ args: services, flags: connectFlags });
  const connection = withGlobals({
    commands: {
      connect,
      add: connect,
      reconnect: withGlobals({ flags: [serviceFlag, noWait] }),
      list: withGlobals({}),
      ls: withGlobals({}),
      status: withGlobals({ flags: [serviceFlag] }),
      grant: withGlobals({ flags: [serviceFlag] }),
      revoke: withGlobals({
        flags: [
          serviceFlag,
          { name: "--everyone" },
          { name: "--session", values: [] },
          { name: "--user", values: [] },
        ],
      }),
      grants: withGlobals({}),
      fetch: withGlobals({
        args: services,
        flags: [
          { name: "--method", values: HTTP_METHODS },
          { name: "--data", values: [] },
          { name: "--header", values: [] },
          aliasFlag,
        ],
      }),
      remove: withGlobals({ flags: [serviceFlag] }),
      disconnect: withGlobals({ flags: [serviceFlag] }),
    },
  });

  const model = withGlobals({
    commands: {
      connect: withGlobals({
        commands: {
          claude: withGlobals({
            flags: [{ name: "--code", values: [] }, { name: "--token-stdin" }],
          }),
          codex: withGlobals({
            flags: [{ name: "--code", values: [] }],
          }),
        },
      }),
    },
  });

  return withGlobals({
    commands: {
      login: withGlobals({
        flags: [{ name: "--no-browser" }, { name: "--force" }],
      }),
      logout: withGlobals({ flags: [{ name: "--local" }] }),
      whoami: withGlobals({}),
      billing: withGlobals({}),
      credits: withGlobals({}),
      upgrade: withGlobals({ args: ["max", "pro"] }),
      connection,
      connections: connection,
      model,
      models: model,
      "model-access": model,
      computer: withGlobals({
        commands: {
          memory: withGlobals({
            commands: {
              clone: withGlobals({
                flags: [{ name: "--directory", values: [] }],
              }),
              remote: withGlobals({}),
            },
          }),
          "model-fallbacks": withGlobals({
            commands: {
              list: withGlobals({}),
              show: withGlobals({}),
              add: withGlobals({
                flags: [
                  providerFlag,
                  { name: "--kind", values: ["api_key", "subscription"] },
                  labelFlag,
                  { name: "--value-stdin" },
                ],
              }),
              move: withGlobals({ flags: [{ name: "--to", values: [] }] }),
              rename: withGlobals({ flags: [labelFlag] }),
              remove: withGlobals({}),
            },
          }),
          "model-key": withGlobals({
            commands: {
              show: withGlobals({}),
              list: withGlobals({}),
              set: withGlobals({
                flags: [providerFlag, { name: "--value-stdin" }],
              }),
              remove: withGlobals({ flags: [providerFlag] }),
              clear: withGlobals({ flags: [providerFlag] }),
            },
          }),
        },
      }),
      completion: withGlobals({ args: [...COMPLETION_SHELLS] }),
    },
  });
}

function flatten(node: CommandNode, parts: string[] = []): Frame[] {
  const path = parts.join("/");
  const commands = Object.keys(node.commands ?? {});
  const args = [...(node.args ?? [])];
  const flags = [...(node.flags ?? [])];
  const waitForArg = args.length > 0;
  const frames: Frame[] = [
    {
      path,
      commands,
      args,
      flags: waitForArg
        ? flags.filter((flag) => GLOBAL_FLAG_NAMES.has(flag.name))
        : flags,
    },
  ];
  for (const [name, child] of Object.entries(node.commands ?? {})) {
    frames.push(...flatten(child, [...parts, name]));
  }
  if (waitForArg) {
    for (const arg of args) {
      frames.push({
        path: path ? `${path}/${arg}` : arg,
        commands: [],
        args: [],
        flags,
      });
    }
  }
  return frames;
}

function valueFlagNames(frames: Frame[]): string[] {
  const names = new Set<string>();
  for (const frame of frames) {
    for (const flag of frame.flags) {
      if (flag.values !== undefined) names.add(flag.name);
    }
  }
  return [...names].sort();
}

function closedFlagValues(frames: Frame[]): [string, string[]][] {
  const map = new Map<string, string[]>();
  for (const frame of frames) {
    for (const flag of frame.flags) {
      if (!flag.values?.length) continue;
      const existing = map.get(flag.name) ?? [];
      map.set(flag.name, [...new Set([...existing, ...flag.values])]);
    }
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function wordsOf(frame: Frame): string[] {
  return [...frame.commands, ...frame.args, ...frame.flags.map((flag) => flag.name)];
}

function validPaths(frames: Frame[]): string[] {
  return frames.map((frame) => frame.path).filter((path) => path.length > 0);
}

function bashScript(frames: Frame[]): string {
  const takes = valueFlagNames(frames);
  const closed = closedFlagValues(frames);
  const closedNames = new Set(closed.map(([name]) => name));
  const freeform = takes.filter(
    (name) => name !== "--directory" && !closedNames.has(name),
  );
  const paths = validPaths(frames);
  const lines = [
    "# bash completion for opencomputer",
    "_opencomputer() {",
    "  local cur prev path w i next",
    "  COMPREPLY=()",
    '  cur="${COMP_WORDS[COMP_CWORD]}"',
    '  prev="${COMP_WORDS[COMP_CWORD-1]}"',
    "",
    '  case "$prev" in',
  ];
  for (const [flag, values] of closed) {
    lines.push(
      `    ${flag}) COMPREPLY=($(compgen -W "${values.join(" ")}" -- "$cur")); return ;;`,
    );
  }
  lines.push(
    '    --directory) COMPREPLY=($(compgen -d -- "$cur")); return ;;',
  );
  if (freeform.length) {
    lines.push(`    ${freeform.join("|")}) COMPREPLY=(); return ;;`);
  }
  lines.push("  esac", "");
  lines.push('  path=""');
  lines.push("  i=1");
  lines.push("  while [[ $i -lt $COMP_CWORD ]]; do");
  lines.push('    w="${COMP_WORDS[i]}"');
  lines.push('    case "$w" in');
  lines.push("      -*)");
  lines.push(`        case "$w" in ${takes.join("|")}) i=$((i + 1)) ;; esac`);
  lines.push("        ;;");
  lines.push("      *)");
  lines.push('        next="${path:+$path/}$w"');
  lines.push(
    `        case "$next" in ${paths.join("|")}) path="$next" ;; esac`,
  );
  lines.push("        ;;");
  lines.push("    esac");
  lines.push("    i=$((i + 1))");
  lines.push("  done", "");
  lines.push('  case "$path" in');
  for (const frame of frames) {
    const pattern = frame.path === "" ? '""' : `"${frame.path}"`;
    lines.push(
      `    ${pattern}) COMPREPLY=($(compgen -W "${wordsOf(frame).join(" ")}" -- "$cur")) ;;`,
    );
  }
  lines.push("  esac");
  lines.push("}", "");
  lines.push("complete -F _opencomputer opencomputer");
  return `${lines.join("\n")}\n`;
}

function zshScript(frames: Frame[]): string {
  const takes = valueFlagNames(frames);
  const closed = closedFlagValues(frames);
  const closedNames = new Set(closed.map(([name]) => name));
  const freeform = takes.filter(
    (name) => name !== "--directory" && !closedNames.has(name),
  );
  const paths = validPaths(frames);
  const lines = [
    "#compdef opencomputer",
    "_opencomputer() {",
    "  local cur prev path w i next",
    "  local -a opts",
    '  cur="${words[CURRENT]}"',
    '  prev="${words[CURRENT-1]}"',
    "",
    '  case "$prev" in',
  ];
  for (const [flag, values] of closed) {
    lines.push(`    ${flag})`);
    lines.push(`      opts=(${values.join(" ")})`);
    lines.push('      compadd -- "${opts[@]}"');
    lines.push("      return");
    lines.push("      ;;");
  }
  lines.push("    --directory)");
  lines.push("      _files -/");
  lines.push("      return");
  lines.push("      ;;");
  if (freeform.length) {
    lines.push(`    ${freeform.join("|")}) return ;;`);
  }
  lines.push("  esac", "");
  lines.push('  path=""');
  lines.push("  i=2");
  lines.push("  while (( i < CURRENT )); do");
  lines.push('    w="${words[i]}"');
  lines.push('    case "$w" in');
  lines.push("      -*)");
  lines.push(`        case "$w" in ${takes.join("|")}) i=$((i + 1)) ;; esac`);
  lines.push("        ;;");
  lines.push("      *)");
  lines.push('        next="${path:+$path/}$w"');
  lines.push(
    `        case "$next" in ${paths.join("|")}) path="$next" ;; esac`,
  );
  lines.push("        ;;");
  lines.push("    esac");
  lines.push("    i=$((i + 1))");
  lines.push("  done", "");
  lines.push('  case "$path" in');
  for (const frame of frames) {
    const pattern = frame.path === "" ? '""' : `"${frame.path}"`;
    lines.push(`    ${pattern}) opts=(${wordsOf(frame).join(" ")}) ;;`);
  }
  lines.push("  esac");
  lines.push('  compadd -- "${opts[@]}"');
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

function fishFlag(flag: FlagSpec): string {
  const long = flag.name.slice(2);
  const parts = [`complete -c opencomputer -l ${long}`];
  if (flag.values !== undefined) {
    parts.push("-r");
    if (flag.name === "--directory") {
      parts.push("-a '(__fish_complete_directories)'");
    } else if (flag.values.length) {
      parts.push(`-a '${flag.values.join(" ")}'`);
    }
  }
  return parts.join(" ");
}

function fishScript(frames: Frame[]): string {
  const takes = valueFlagNames(frames);
  const paths = validPaths(frames);
  const lines = [
    "function __opencomputer_path",
    "  set -l tokens (commandline -opc)",
    "  set -e tokens[1]",
    "  set -l path ''",
    "  set -l skip 0",
    "  for w in $tokens",
    "    if test $skip -eq 1",
    "      set skip 0",
    "      continue",
    "    end",
    "    if string match -q -- '-*' $w",
    `      switch $w`,
    `        case ${takes.join(" ")}`,
    "          set skip 1",
    "      end",
    "      continue",
    "    end",
    "    set -l next $w",
    "    if test -n \"$path\"",
    '      set next "$path/$w"',
    "    end",
    "    switch $next",
    `      case ${paths.join(" ")}`,
    "        set path $next",
    "    end",
    "  end",
    "  printf '%s' $path",
    "end",
    "",
    "complete -c opencomputer -f",
  ];

  const emittedGlobal = new Set<string>();
  for (const frame of frames) {
    const condition =
      frame.path === ""
        ? "test -z (__opencomputer_path)"
        : `test (__opencomputer_path) = ${frame.path}`;
    if (frame.commands.length || frame.args.length) {
      lines.push(
        `complete -c opencomputer -n '${condition}' -a '${[...frame.commands, ...frame.args].join(" ")}'`,
      );
    }
    for (const flag of frame.flags) {
      if (GLOBAL_FLAG_NAMES.has(flag.name)) {
        if (frame.path !== "" || emittedGlobal.has(flag.name)) continue;
        emittedGlobal.add(flag.name);
        lines.push(fishFlag(flag));
        continue;
      }
      lines.push(
        `complete -c opencomputer -n '${condition}' ${fishFlag(flag).replace("complete -c opencomputer ", "")}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function isCompletionShell(value: string): value is CompletionShell {
  return (COMPLETION_SHELLS as readonly string[]).includes(value);
}

export function completionScript(shell: string): string {
  if (!isCompletionShell(shell)) {
    throw new Error(
      `Unknown shell ${shell}. Usage: opencomputer completion bash|zsh|fish`,
    );
  }
  const frames = flatten(commandTree());
  switch (shell) {
    case "bash":
      return bashScript(frames);
    case "zsh":
      return zshScript(frames);
    case "fish":
      return fishScript(frames);
  }
}

export function completionOutput(args: readonly string[]): string {
  if (!args.length || args.includes("--help")) return COMPLETION_USAGE;
  const positional = args.filter((arg) => !arg.startsWith("-"));
  const shell = positional[0];
  if (shell === undefined) return COMPLETION_USAGE;
  if (positional.length > 1) {
    throw new Error(`Unexpected argument: ${positional[1]}`);
  }
  return completionScript(shell);
}

export function runCompletion(args: readonly string[]): void {
  process.stdout.write(completionOutput(args));
}
