import { spawnSync } from "node:child_process";

// The organization's memory repository (work 170): what its computer sessions
// learned, in the Agent Memory Repo format. `opencomputer computer memory`
// lets a person read and edit it locally; every session already has it as
// `memory/`.

/** A one-hour git credential for the memory repository. */
export interface MemoryRepositoryCredential {
  remoteUrl: string;
  username: string;
  password: string;
  expiresAt: string;
}

/**
 * Git configuration that authenticates one call to the repository, passed in
 * the environment so the credential never appears in argv, a remote, or a
 * config file.
 */
function gitAuthEnvironment(
  credential: MemoryRepositoryCredential,
): Record<string, string> {
  const authorization = Buffer.from(
    `${credential.username}:${credential.password}`,
  ).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${new URL(credential.remoteUrl).origin}/.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${authorization}`,
    GIT_TERMINAL_PROMPT: "0",
  };
}

/**
 * The git config of a memory clone: its credential helper asks this CLI for
 * a fresh one-hour credential on every fetch and push, so no token is ever
 * written to disk. `apiUrl` pins the gateway the clone came from.
 */
export function memoryCredentialHelper(apiUrl: string): string {
  return `!opencomputer --api-url ${shellQuote(apiUrl)} computer memory git-credential`;
}

/**
 * Answers a git credential helper request (`get` with its attributes on
 * stdin): the credential for its own remote, nothing for any other host, so
 * git moves on to the next helper.
 */
export function gitCredentialResponse(
  operation: string | undefined,
  request: string,
  credential: MemoryRepositoryCredential,
): string {
  if (operation !== "get") return "";
  const fields = new Map(
    request
      .split("\n")
      .map((line) => line.split(/=(.*)/s, 2) as [string, string?])
      .filter((pair): pair is [string, string] => pair[1] !== undefined),
  );
  const remote = new URL(credential.remoteUrl);
  if (fields.get("protocol") !== remote.protocol.replace(/:$/, "")) return "";
  if (fields.get("host") !== remote.host) return "";
  return `username=${credential.username}\npassword=${credential.password}\n`;
}

/** Clones the memory repository into `directory` and installs the credential helper. */
export function cloneMemoryRepository(input: {
  credential: MemoryRepositoryCredential;
  directory: string;
  apiUrl: string;
}): void {
  run(["clone", input.credential.remoteUrl, input.directory], {
    ...process.env,
    ...gitAuthEnvironment(input.credential),
  });
  const origin = new URL(input.credential.remoteUrl).origin;
  run(
    [
      "-C",
      input.directory,
      "config",
      `credential.${origin}.helper`,
      memoryCredentialHelper(input.apiUrl),
    ],
    process.env,
  );
}

function run(args: string[], env: NodeJS.ProcessEnv): void {
  const result = spawnSync("git", args, { stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args[0] === "-C" ? args[2] : args[0]} failed`);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
