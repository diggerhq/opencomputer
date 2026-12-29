import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { SERVICE_CONNECTIONS } from "./commands.js";
import {
  COMPLETION_SHELLS,
  COMPLETION_USAGE,
  completionOutput,
  completionScript,
} from "./completion.js";
import { ORG_KEY_PROVIDERS } from "./computer-model-key.js";

const cli = fileURLToPath(new URL("./index.js", import.meta.url));

const TOP_LEVEL = [
  "login",
  "logout",
  "whoami",
  "billing",
  "upgrade",
  "connection",
  "computer",
  "model",
  "completion",
] as const;

const NESTED = [
  "connect",
  "grant",
  "fetch",
  "reconnect",
  "status",
  "revoke",
  "grants",
  "remove",
  "memory",
  "model-fallbacks",
  "model-key",
  "clone",
  "remote",
  "claude",
  "codex",
] as const;

function assertRealTree(script: string, shell: string): void {
  for (const word of [...TOP_LEVEL, ...NESTED]) {
    assert.match(script, new RegExp(`\\b${word}\\b`), `${shell} missing ${word}`);
  }
  for (const service of SERVICE_CONNECTIONS) {
    assert.match(
      script,
      new RegExp(`\\b${service}\\b`),
      `${shell} missing connection ${service}`,
    );
  }
  for (const provider of ORG_KEY_PROVIDERS) {
    assert.match(
      script,
      new RegExp(`\\b${provider}\\b`),
      `${shell} missing provider ${provider}`,
    );
  }
  assert.match(script, /\bapi_key\b/);
  assert.match(script, /\bsubscription\b/);
  assert.doesNotMatch(script, /\bsandbox\b/);
  assert.doesNotMatch(script, /\bopensandbox\b/);
  assert.doesNotMatch(script, /\bcheckpoint\b/);
}

function runCli(argv: string[]) {
  return spawnSync(process.execPath, [cli, ...argv], {
    encoding: "utf8",
    env: {
      ...process.env,
      OPENCOMPUTER_API_KEY: "",
      OPENCOMPUTER_CONFIG: "/dev/null",
      OPENCOMPUTER_API_URL: "https://127.0.0.1:1",
    },
  });
}

test("bash completion covers the real command tree", () => {
  const script = completionScript("bash");
  assert.match(script, /^# bash completion for opencomputer/m);
  assert.match(script, /complete -F _opencomputer opencomputer/);
  assertRealTree(script, "bash");
});

test("zsh completion covers the real command tree", () => {
  const script = completionScript("zsh");
  assert.equal(script.startsWith("#compdef opencomputer\n"), true);
  assertRealTree(script, "zsh");
});

test("fish completion covers the real command tree", () => {
  const script = completionScript("fish");
  assert.match(script, /complete -c opencomputer/);
  assert.match(script, /function __opencomputer_path/);
  assertRealTree(script, "fish");
});

test("unknown shells are rejected with usage", () => {
  assert.throws(
    () => completionScript("powershell"),
    /Unknown shell powershell\. Usage: opencomputer completion bash\|zsh\|fish/,
  );
  assert.throws(() => completionOutput(["elvish"]), /Usage: opencomputer completion/);
  assert.throws(() => completionScript(""), /Usage: opencomputer completion/);
});

test("completion --help and a missing shell print install usage", () => {
  assert.equal(completionOutput([]), COMPLETION_USAGE);
  assert.equal(completionOutput(["--help"]), COMPLETION_USAGE);
  assert.equal(completionOutput(["bash", "--help"]), COMPLETION_USAGE);
  assert.match(COMPLETION_USAGE, /opencomputer completion zsh {2}> "\$\{fpath\[1\]\}\/_opencomputer"/);
  assert.match(
    COMPLETION_USAGE,
    /opencomputer completion bash > ~\/\.local\/share\/bash-completion\/completions\/opencomputer/,
  );
  assert.match(
    COMPLETION_USAGE,
    /opencomputer completion fish > ~\/\.config\/fish\/completions\/opencomputer\.fish/,
  );
});

test("extra positional arguments are rejected", () => {
  assert.throws(
    () => completionOutput(["bash", "zsh"]),
    /Unexpected argument: zsh/,
  );
});

test("each shell's script is distinct and includes parsed aliases", () => {
  const scripts = COMPLETION_SHELLS.map((shell) => completionScript(shell));
  assert.equal(new Set(scripts).size, 3);
  for (const script of scripts) {
    for (const alias of [
      "credits",
      "connections",
      "add",
      "ls",
      "disconnect",
      "models",
      "model-access",
      "show",
      "clear",
    ]) {
      assert.match(script, new RegExp(`\\b${alias}\\b`), `missing alias ${alias}`);
    }
  }
});

test("completion bash runs offline with no API key", () => {
  const result = runCli(["completion", "bash"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /complete -F _opencomputer opencomputer/);
  assert.equal(result.stderr, "");
});

test("completion --help runs offline with no API key", () => {
  const result = runCli(["completion", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /opencomputer completion bash\|zsh\|fish/);
  assert.equal(result.stderr, "");
});

test("unknown shell exits 1 without contacting the API", () => {
  const result = runCli(["completion", "powershell"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown shell powershell/);
  assert.match(result.stderr, /Usage: opencomputer completion bash\|zsh\|fish/);
});

test("global flags before completion still print a script offline", () => {
  const result = runCli(["--json", "completion", "zsh"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^#compdef opencomputer/m);
});

test("top-level help lists completion", () => {
  const result = runCli(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /opencomputer completion bash\|zsh\|fish/);
});
