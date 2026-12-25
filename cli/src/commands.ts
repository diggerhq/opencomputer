import {
  OpenComputerClient,
  type ComputerConnectRequest,
  type ManagedAgentEvent,
  type ManagedAgentLog,
  type ManagedGitHubInstallation,
  type ComputerServiceAttachment,
  type ManagedGitHubStatus,
  type ManagedSessionSnapshot,
  type ManagedSessionSummary,
  type MemoryBindings,
  type MemoryDocument,
  type MemoryDocumentMeta,
  type ProjectEnvironment,
  type ProjectEnvironmentMode,
} from "./api.js";
import { login, logout } from "./auth.js";
import {
  creditsFooter,
  creditsSummary,
  fetchCredits,
  formatBilling,
  upgradePlanLabel,
  upgradeUrlFor,
  UPGRADE_PLAN,
} from "./billing.js";
import { codexLogin } from "./codex-oauth.js";
import { cloneMemoryRepository, gitCredentialResponse } from "./computer-memory.js";
import {
  codexAuthJson,
  type ComputerConnectProvider,
  connectSuccessMessage,
  isClaudeSetupToken,
  runClaudeSetupToken,
  sendComputerConnect,
  takeModelConnectArgs,
} from "./computer-connect.js";
import { resolveConfig } from "./config.js";
import {
  publishProjectDeployment,
  runCloudDevelopment,
  runDeploymentWatch,
} from "./dev.js";
import {
  describeResolution,
  ensureProjectBinding,
  findOpenComputerProjectRoot,
  projectEnvironmentMode,
} from "./binding.js";
import {
  projectEnvironments,
  resolveDeployAlias,
  resolveEnvironment,
  resolveEnvironmentFilter,
  workingEnvironment,
} from "./scope.js";
import {
  assertStarterTarget,
  buildAgentArtifact,
  findAgentRoot,
  initializeAgentProject,
} from "./project.js";
import {
  developmentAgentReference,
  parseSessionCommand,
  parseSessionListOptions,
  resolveProjectAgent,
} from "./session-command.js";
import {
  type DownloadResult,
  downloadWorkspace,
  downloadWorkspaceFile,
  formatSize,
  listWorkspaceFiles,
  normalizeWorkspacePath,
  resolveSingleDestination,
} from "./session-files.js";
import { formatSessionEvent } from "./session-prompt.js";
import {
  buildTemplateProject,
  normalizeTemplateRepositoryUrl,
  readTemplateManifest,
  templateDeployUrl,
} from "./template.js";
import {
  defaultTemplateDirectory,
  materializeTemplateCheckout,
} from "./template-local.js";
import { materializeProjectArchive } from "./project-local.js";
import { pushToAutomationsRepository } from "./push.js";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline/promises";
import { doctorProject, type DoctorResult } from "./doctor.js";
import { CLIError } from "./errors.js";
import {
  createSessionWithMemory,
  ensureMemoryDocuments,
  memoryResources,
  saveMemoryEdit,
  type EnsuredMemoryDocument,
  type MemoryEditDraft,
  type MemoryResourceSummary,
} from "./memory-commands.js";
import {
  COMPUTER_MODEL_KEY_USAGE,
  formatOrgModelKeys,
  ORG_KEY_PROVIDERS,
  orgKeyProvider,
} from "./computer-model-key.js";
import {
  COMPUTER_MODEL_FALLBACKS_USAGE,
  formatOrgFallbacks,
  movedOrder,
  orgFallbackKind,
} from "./computer-model-fallbacks.js";

export interface GlobalOptions {
  apiUrl?: string;
  apiKey?: string;
  json: boolean;
  verbose?: boolean;
  idempotencyKey?: string;
}

export function deploymentAlias(
  requestedAlias?: string,
  mode: ProjectEnvironmentMode = "legacy",
): string {
  return resolveDeployAlias(mode, requestedAlias);
}

export function shouldBindModelAccessProject(
  projectReference: string | undefined,
  currentAgentRoot: string | null | undefined,
): boolean {
  return Boolean(projectReference || currentAgentRoot);
}

export const SERVICE_CONNECTIONS = [
  "gmail",
  "calendar",
  "drive",
  "sheets",
  "linear",
] as const;

export function githubEnvironments(
  value?: string,
  mode: ProjectEnvironmentMode = "legacy",
): ProjectEnvironment[] {
  const filter = resolveEnvironmentFilter(mode, value);
  return filter ? [filter] : [...projectEnvironments(mode)];
}

export function githubEnvironmentsConnected(
  status: ManagedGitHubStatus,
  environments: readonly ProjectEnvironment[],
): boolean {
  return environments.every((environment) =>
    status.environments.some(
      (entry) => entry.environment === environment && entry.state === "active",
    ),
  );
}

export function selectGitHubInstallation(
  connections: ManagedGitHubInstallation[],
  selector?: string,
): ManagedGitHubInstallation | undefined {
  const active = connections.filter(
    (connection) => connection.state === "active",
  );
  if (selector) {
    const matches = active.filter(
      (connection) =>
        connection.id === selector || connection.accountLogin === selector,
    );
    if (matches.length === 1) return matches[0];
    if (!matches.length) {
      throw new Error(
        `No active GitHub App connection matches ${JSON.stringify(selector)}.`,
      );
    }
    throw new Error(
      `More than one GitHub App connection belongs to @${selector}; use its connection id.`,
    );
  }
  if (active.length === 1) return active[0];
  if (active.length > 1) {
    throw new Error(
      "More than one GitHub App connection is available. Pass --connection <id|account>.\n" +
        active
          .map(
            (connection) => `  ${connection.id}  @${connection.accountLogin}`,
          )
          .join("\n"),
    );
  }
  return undefined;
}

export function validateGitHubConnectionChoice(
  forceNew: boolean,
  connectionSelector?: string,
): void {
  if (forceNew && connectionSelector) {
    throw new Error("Choose either --new or --connection, not both.");
  }
}

function printJSON(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printJSONLine(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function flag(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

/** The `connection revoke` flag that names one grant to the computer. */
function grantFlag(scope: ComputerServiceAttachment["scope"], subject: string): string {
  return scope === "everyone" ? "--everyone" : `--${scope} ${subject}`;
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  args.splice(index, 2);
  return value;
}

function options(args: string[], name: string): string[] {
  const values: string[] = [];
  for (;;) {
    const value = option(args, name);
    if (value === undefined) return values;
    values.push(value);
  }
}

function environmentOption(
  value: string | undefined,
  mode: ProjectEnvironmentMode,
): ProjectEnvironment {
  return resolveEnvironment(mode, value);
}

/** An `--environment` filter with no project to say what mode applies: any canonical name. */
function legacyEnvironmentFilter(value: string): ProjectEnvironment {
  if (
    value === "default" ||
    value === "development" ||
    value === "production"
  ) {
    return value;
  }
  throw new Error("--environment must be default, development, or production");
}

function databaseParameter(value: string): string | number | boolean | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      parsed === null ||
      typeof parsed === "string" ||
      typeof parsed === "boolean" ||
      (typeof parsed === "number" && Number.isFinite(parsed))
    )
      return parsed;
  } catch {
    // The error below explains the accepted CLI form.
  }
  throw new Error(
    `--parameter expects a JSON string, finite number, boolean, or null; received ${JSON.stringify(value)}`,
  );
}

function printDatabaseResult(result: {
  columns: string[];
  rows: Array<Record<string, string | number | null>>;
  truncated: boolean;
}): void {
  if (!result.columns.length) {
    process.stdout.write("Query completed without returning columns.\n");
    return;
  }
  process.stdout.write(`${result.columns.join("\t")}\n`);
  for (const row of result.rows) {
    process.stdout.write(
      `${result.columns
        .map((column) => {
          const value = row[column];
          return value === null || value === undefined
            ? "NULL"
            : String(value).replace(/[\t\r\n]+/g, " ");
        })
        .join("\t")}\n`,
    );
  }
  if (result.truncated)
    process.stdout.write(
      "Result truncated; add LIMIT and paginate the query.\n",
    );
}

type ModelAccessProvider = "claude" | "codex" | "openrouter" | "openai-compatible";

function isModelAccessProvider(value: string | undefined): value is ModelAccessProvider {
  return (
    value === "claude" ||
    value === "codex" ||
    value === "openrouter" ||
    value === "openai-compatible"
  );
}

function consumeModelAccessProvider(args: string[]): ModelAccessProvider {
  if (isModelAccessProvider(args[0])) return args.shift() as ModelAccessProvider;
  return "codex";
}

/**
 * `model connect claude|codex --code <code>`: obtain a fresh subscription
 * credential on this machine and hand it, with the dashboard's connect code,
 * to the organization's computer. Never reads ~/.codex/auth.json or Claude
 * Code's own login: a separate login keeps the person's own CLIs signed in.
 */
async function connectComputerSubscription(
  provider: ComputerConnectProvider,
  code: string,
  tokenStdin: boolean,
  client: OpenComputerClient,
  globals: GlobalOptions,
): Promise<void> {
  // Progress and the provider's own UI go to stderr under --json (stdout
  // carries only the JSON answer) or when stdout is not the terminal.
  const display =
    globals.json || !process.stdout.isTTY ? process.stderr : process.stdout;
  let body: ComputerConnectRequest;
  if (provider === "codex") {
    display.write(
      "Opening your browser to sign in to ChatGPT. Use the account that has your plan.\n",
    );
    // The computer's Codex harness uses the token as codex_cli_rs.
    const { credential, idToken } = await codexLogin("codex_cli_rs");
    body = {
      code,
      provider,
      authJson: codexAuthJson({
        idToken,
        accessToken: credential.access_token,
        refreshToken: credential.refresh_token,
      }),
    };
  } else {
    body = {
      code,
      provider,
      token: tokenStdin
        ? await claudeTokenFromStdin()
        : await claudeTokenFromSetupToken(display),
    };
  }
  const response = await sendComputerConnect(client, body);
  if (globals.json) printJSON(response);
  else process.stdout.write(connectSuccessMessage(provider));
}

async function claudeTokenFromStdin(): Promise<string> {
  if (process.stdin.isTTY)
    throw new CLIError(
      "value_stdin_required",
      "--token-stdin needs the token piped in.",
      'Use `printf %s "$TOKEN" | npx -y @opencomputer/cli@latest model connect claude --code <code> --token-stdin`, or drop --token-stdin to run `claude setup-token`.',
    );
  const token = (await readStdinValue(true)).trim();
  if (!isClaudeSetupToken(token))
    throw new CLIError(
      "claude_token_invalid",
      "Standard input is not a Claude setup token (sk-ant-oat01-…).",
      "Pipe exactly the token `claude setup-token` printed.",
    );
  return token;
}

async function claudeTokenFromSetupToken(
  display: NodeJS.WriteStream,
): Promise<string> {
  if (!process.stdin.isTTY)
    throw new CLIError(
      "interactive_terminal_required",
      "`claude setup-token` needs an interactive terminal.",
      "Run this in a terminal, or run `claude setup-token` yourself and pipe its token in with --token-stdin.",
    );
  display.write(
    "Running `claude setup-token`. Sign in with the Claude account that has your plan;\n" +
      "the token it creates goes to your computer and is not saved on this machine.\n\n",
  );
  const result = await runClaudeSetupToken(display);
  if (result.token) {
    display.write("\nRead the token. Connecting it to your computer…\n");
    return result.token;
  }
  if (result.signal || (result.exitCode !== null && result.exitCode !== 0))
    throw new CLIError(
      "claude_setup_token_failed",
      "`claude setup-token` did not finish.",
      "Run the command again; the connect code still works until it is used or expires.",
    );
  // Windows (no PTY recorder), or output this CLI could not read: ask.
  if (result.pty)
    display.write("\nCould not read the token from `claude setup-token`'s output.\n");
  const pasted = (
    await readTemplateSecretValue(
      "Paste the token `claude setup-token` printed (input hidden): ",
    )
  ).replace(/\s+/g, "");
  if (!isClaudeSetupToken(pasted))
    throw new CLIError(
      "claude_token_invalid",
      "That is not a Claude setup token (sk-ant-oat01-…).",
      "Run the command again and paste the whole token, or pipe it in with --token-stdin.",
    );
  return pasted;
}

async function readTemplateSecretValue(
  prompt = "Secret value (hidden): ",
): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const value = Buffer.concat(chunks)
      .toString("utf8")
      .replace(/\r?\n$/, "");
    if (!value) throw new Error("Secret value was empty");
    return value;
  }
  process.stderr.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = (error?: Error): void => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stderr.write("\n");
      if (error) reject(error);
      else if (!value) reject(new Error("Secret value was empty"));
      else resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      for (const byte of chunk) {
        if (byte === 3) return finish(new Error("Secret entry cancelled"));
        if (byte === 10 || byte === 13) return finish();
        if (byte === 8 || byte === 127) value = value.slice(0, -1);
        else value += String.fromCharCode(byte);
      }
    };
    process.stdin.on("data", onData);
  });
}

async function readStdinValue(enabled: boolean): Promise<string> {
  if (!enabled) {
    throw new CLIError(
      "value_stdin_required",
      "A value must be supplied through standard input.",
      "Pipe the value into this command and add `--value-stdin`.",
    );
  }
  if (process.stdin.isTTY) {
    throw new CLIError(
      "value_stdin_required",
      "--value-stdin requires piped standard input.",
      'Use `printf %s "$VALUE" | opencomputer ... --value-stdin`.',
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const value = Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");
  if (!value) throw new Error("Standard-input value was empty");
  return value;
}

function printDoctor(result: DoctorResult, json: boolean): void {
  if (json) return printJSON(result);
  for (const item of result.diagnostics) {
    process.stdout.write(
      `${item.severity.toUpperCase()} ${item.code} ${item.file}${item.line ? `:${item.line}` : ""}\n` +
        `  ${item.message}\n  fix: ${item.hint}\n`,
    );
  }
  const { project, agents } = result.resolution;
  process.stdout.write(
    project
      ? `Project: ${project.name} (${project.id}) at ${project.apiUrl}\n`
      : "Project: not linked. Run `opencomputer link --project <id|slug>` or `opencomputer link --create-project <name>`.\n",
  );
  for (const agent of agents) {
    process.stdout.write(
      `Agent:   ${agent.localId}${agent.agentId ? ` -> ${agent.agentId}` : ""}\n`,
    );
  }
  process.stdout.write(
    `${result.ok ? "Doctor passed" : "Doctor failed"}: ${result.summary.errors} errors, ` +
      `${result.summary.warnings} warnings in ${result.durationMs}ms.\n`,
  );
}

async function selectedProject(
  client: OpenComputerClient,
  config: Awaited<ReturnType<typeof resolveConfig>>,
  reference?: string,
): Promise<SelectedProject> {
  if (reference) {
    const project = (await client.projects()).find(
      (candidate) => candidate.id === reference || candidate.slug === reference,
    );
    if (!project) throw new Error(`Project ${reference} was not found.`);
    const agent = project.agents[0];
    if (!agent) throw new Error(`Project ${project.name} has no agents.`);
    return {
      projectId: project.id,
      agentId: agent.id,
      environmentMode: projectEnvironmentMode(project),
    };
  }
  const root = await findOpenComputerProjectRoot(process.cwd());
  const binding = await ensureProjectBinding(client, config, root);
  return {
    projectId: binding.projectId,
    agentId: binding.agentId,
    environmentMode: binding.environmentMode,
  };
}

/** A project a command acts on; `--project` selects it for this command only. */
interface SelectedProject {
  projectId: string;
  agentId: string;
  environmentMode: ProjectEnvironmentMode;
}

async function selectedSessionAgent(
  client: OpenComputerClient,
  project: { projectId: string; agentId: string },
  selector?: string,
): Promise<string> {
  if (!selector) return project.agentId;
  const current = (await client.projects()).find(
    (candidate) => candidate.id === project.projectId,
  );
  if (!current) {
    throw new Error("The bound project is no longer available.");
  }
  return resolveProjectAgent(current.agents, selector);
}

function printLog(entry: ManagedAgentLog, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(entry)}\n`);
    return;
  }
  const message =
    typeof entry.data.message === "string"
      ? entry.data.message
      : Object.keys(entry.data).length
        ? JSON.stringify(entry.data)
        : "";
  process.stdout.write(
    `${entry.timestamp} ${entry.level.toUpperCase().padEnd(5)} ` +
      `${entry.agentId} ${entry.sessionId} ${entry.event}` +
      `${message ? ` ${message}` : ""}\n`,
  );
}

async function requireAgentRoot(): Promise<string> {
  const root = await findAgentRoot();
  if (!root) {
    throw new Error(
      "No OpenComputer agent repository found. Run `opencomputer init <directory>` first.",
    );
  }
  return root;
}

function printSession(
  session: ManagedSessionSnapshot | ManagedSessionSummary,
): void {
  const deployment = session.deploymentId
    ? session.deploymentId.slice(session.deploymentId.lastIndexOf(":") + 1)
    : "—";
  const labels =
    "labels" in session && Object.keys(session.labels).length
      ? "  " +
        Object.entries(session.labels)
          .map(([key, value]) => `${key}=${value}`)
          .join(",")
      : "";
  const reference =
    session.externalReference !== undefined
      ? `  ref=${session.externalReference}`
      : "";
  process.stdout.write(
    `${session.id}  ${session.status.padEnd(15)}  ` +
      `${session.agentId ?? "—"}  ${deployment.slice(0, 12)}${labels}${reference}\n`,
  );
}

// Project memory (docs/agents/document-memory.mdx, "Owner access").

const MEMORY_USAGE =
  "Use `opencomputer memory list [<resource>]|show|create|edit|freeze|unfreeze|export|remove`.";

function memoryWriterLabel(document: MemoryDocumentMeta): string {
  return document.writer.kind === "agent"
    ? `agent ${document.writer.sessionId}`
    : "owner";
}

function memorySizeLabel(document: MemoryDocumentMeta): string {
  return (
    `${document.bytes}/${document.maxBytes} bytes` +
    (document.bytes > document.maxBytes ? " (over limit)" : "")
  );
}

function printMemoryDocument(document: MemoryDocument): void {
  process.stdout.write(
    `${document.id}  ${document.title}\n` +
      `summary:      ${document.summary || "—"}\n` +
      `agent writes: ${document.agentWrites}\n` +
      `size:         ${memorySizeLabel(document)}\n` +
      `updated:      ${document.updatedAt} by ${memoryWriterLabel(document)}\n` +
      `revision:     ${document.revision}\n\n` +
      `${document.text}${document.text.endsWith("\n") || !document.text ? "" : "\n"}`,
  );
}

async function readMemoryText(args: string[]): Promise<string | undefined> {
  const textFile = option(args, "--text-file");
  const textStdin = flag(args, "--text-stdin");
  if (textFile && textStdin) {
    throw new Error("Choose either --text-file or --text-stdin.");
  }
  if (textFile) return readFile(resolvePath(textFile), "utf8");
  if (!textStdin) return undefined;
  if (process.stdin.isTTY) {
    throw new CLIError(
      "value_stdin_required",
      "--text-stdin requires piped standard input.",
      "Use `cat notes.md | opencomputer memory ... --text-stdin`.",
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function printMemoryResources(
  resources: MemoryResourceSummary[],
  environment: string,
): void {
  if (!resources.length) {
    process.stdout.write(`No ${environment} memory resources.\n`);
    return;
  }
  for (const resource of resources) {
    process.stdout.write(
      `${resource.id.padEnd(24)} ${(resource.provider.kind ?? "document").padEnd(10)} ` +
        `${(resource.provider.maxBytes !== undefined ? `${resource.provider.maxBytes} bytes` : "").padEnd(12)} ` +
        `${(resource.declared ? "declared" : "not declared").padEnd(13)} ` +
        `${resource.documents === undefined ? "" : `${resource.documents} document${resource.documents === 1 ? "" : "s"}`}\n`,
    );
  }
}

// Opens the current text in $VISUAL/$EDITOR and returns what the user saved.
// The file stays in place on a failed save so the edit is not lost.
async function editMemoryTextInEditor(
  resource: string,
  id: string,
  text: string,
): Promise<MemoryEditDraft & { text: string }> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new CLIError(
      "editor_required",
      "memory edit opens an editor and needs an interactive terminal.",
      "Pass --text-file <path> or pipe the new text with --text-stdin.",
    );
  }
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  const directory = await mkdtemp(join(tmpdir(), "opencomputer-memory-"));
  const path = join(directory, `${resource}--${id}.md`);
  await writeFile(path, text, "utf8");
  const result = spawnSync("/bin/sh", ["-c", `${editor} "$1"`, "sh", path], {
    stdio: "inherit",
  });
  if (result.status !== 0) {
    await rm(directory, { recursive: true, force: true });
    throw new Error(`Editor exited with status ${result.status ?? "unknown"}.`);
  }
  return {
    text: await readFile(path, "utf8"),
    path,
    discard: () => rm(directory, { recursive: true, force: true }),
  };
}

function printToolProgress(event: ManagedAgentEvent): void {
  if (
    event.type !== "tool.started" &&
    event.type !== "tool.completed" &&
    event.type !== "tool.failed"
  ) {
    return;
  }

  const tool = String(event.data.tool ?? "tool");
  if (event.type === "tool.started") {
    const title =
      typeof event.data.title === "string" && event.data.title
        ? ` (${event.data.title})`
        : "";
    process.stderr.write(`tool: ${tool}${title}\n`);
    return;
  }

  process.stderr.write(
    `tool: ${tool} ${event.type === "tool.completed" ? "completed" : "failed"}\n`,
  );
}

function printSessionProgress(
  event: ManagedAgentEvent,
  json: boolean,
  verbose: boolean,
): void {
  if (json) return;
  if (verbose) {
    const formatted = formatSessionEvent(event);
    if (formatted) process.stderr.write(`${formatted}\n`);
    return;
  }
  printToolProgress(event);
}

function printAgentEvent(event: ManagedAgentEvent, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(event)}\n`);
    return;
  }
  if (event.type === "message.delta") {
    process.stdout.write(String(event.data.text ?? ""));
  } else if (
    event.type === "message.completed" &&
    typeof event.data.text === "string"
  ) {
    process.stdout.write(`${event.data.text}\n`);
  } else if (event.type === "turn.failed") {
    process.stderr.write(
      `turn failed: ${String(event.data.message ?? "unknown error")}\n`,
    );
  } else {
    printToolProgress(event);
  }
}

async function sendAgentTurn(
  client: OpenComputerClient,
  sessionId: string,
  prompt: string,
  keep: boolean,
  json: boolean,
  idempotencyKey?: string,
): Promise<{ turnId: string; output?: string }> {
  const existing = await client.events(sessionId, 0);
  let cursor = existing.at(-1)?.seq ?? 0;
  const session = await client.session(sessionId);
  if (session.microvmState === "suspended") {
    process.stderr.write(`Resuming ${sessionId}…\n`);
    await client.resumeSession(sessionId);
    const connected = await waitForEvent(
      client,
      sessionId,
      cursor,
      (event) => event.type === "runtime.connected",
      () => undefined,
      90_000,
    );
    cursor = connected.cursor;
  }
  const turn = await client.createTurn(sessionId, prompt, idempotencyKey);
  let streamedText = "";
  let completedText = "";
  const completed = await waitForEvent(
    client,
    sessionId,
    cursor,
    (event) => event.type === "turn.completed" || event.type === "turn.failed",
    (event) => {
      if (event.type === "message.delta") {
        const text = String(event.data.text ?? "");
        streamedText += text;
        if (!json) process.stdout.write(text);
      } else if (
        event.type === "message.completed" &&
        typeof event.data.text === "string"
      ) {
        completedText = event.data.text;
      } else {
        if (!json) printToolProgress(event);
      }
    },
    180_000,
  );
  if (!json && !streamedText && completedText) {
    process.stdout.write(completedText);
  }
  if (!json && (streamedText || completedText)) process.stdout.write("\n");
  if (completed.event.type === "turn.failed") {
    throw new Error(
      String(completed.event.data.message ?? "Agent turn failed"),
    );
  }
  if (!keep) {
    await client.suspendSession(sessionId).catch(() => undefined);
  }
  return {
    turnId: turn.turnId,
    output: streamedText || completedText || undefined,
  };
}

async function attachSession(
  client: OpenComputerClient,
  sessionId: string,
  json: boolean,
): Promise<void> {
  let cursor = 0;
  for (const event of await client.events(sessionId, cursor)) {
    cursor = Math.max(cursor, event.seq);
    printAgentEvent(event, json);
  }
  process.stderr.write("Attached; press Ctrl-C to detach.\n");
  let stopped = false;
  const stop = (): void => {
    stopped = true;
  };
  process.once("SIGINT", stop);
  try {
    while (!stopped) {
      for (const event of await client.events(sessionId, cursor)) {
        cursor = Math.max(cursor, event.seq);
        printAgentEvent(event, json);
        if (event.type === "session.ended") stopped = true;
      }
      if (!stopped) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  } finally {
    process.off("SIGINT", stop);
  }
}

async function tailSession(
  client: OpenComputerClient,
  sessionId: string,
  after: number,
  follow: boolean,
  json: boolean,
): Promise<void> {
  let cursor = after;
  let stopped = false;
  const stop = (): void => {
    stopped = true;
  };
  process.once("SIGINT", stop);
  try {
    do {
      const events = await client.events(sessionId, cursor);
      for (const event of events) {
        cursor = Math.max(cursor, event.seq);
        if (json) printJSONLine({ sessionId, cursor: event.seq, ...event });
        else {
          process.stdout.write(
            `${event.seq} ${event.type} ${JSON.stringify(event.data)}\n`,
          );
        }
      }
      if (follow && !stopped) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } while (follow && !stopped);
  } finally {
    process.off("SIGINT", stop);
  }
}

export function nextAgentEventDeadline(
  deadline: number,
  timeoutMs: number,
  receivedEvents: number,
  now = Date.now(),
): number {
  return receivedEvents > 0 ? now + timeoutMs : deadline;
}

async function waitForEvent(
  client: OpenComputerClient,
  sessionId: string,
  after: number,
  terminal: (event: ManagedAgentEvent) => boolean,
  onEvent: (event: ManagedAgentEvent) => void,
  timeoutMs: number,
): Promise<{ event: ManagedAgentEvent; cursor: number }> {
  let deadline = Date.now() + timeoutMs;
  let cursor = after;
  while (Date.now() < deadline) {
    const events = await client.events(sessionId, cursor);
    for (const event of events) {
      cursor = Math.max(cursor, event.seq);
      onEvent(event);
      if (event.type === "runtime.disconnected") {
        throw new Error(
          typeof event.data.reason === "string"
            ? event.data.reason
            : "The agent runtime disconnected.",
        );
      }
      if (terminal(event)) return { event, cursor };
    }
    // Long-running agent turns may exceed one fixed timeout window while
    // continuing to emit useful progress. Timeout only after a full quiet
    // window with no new durable session events.
    deadline = nextAgentEventDeadline(deadline, timeoutMs, events.length);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Timed out waiting for the agent.");
}

async function runAgent(
  client: OpenComputerClient,
  agent: string,
  prompt: string,
  keep: boolean,
  json: boolean,
  verbose: boolean,
  idempotencyKey?: string,
  memory?: MemoryBindings,
): Promise<unknown> {
  const created = await createSessionWithMemory(client, agent, memory);
  process.stderr.write(`Starting ${agent}…\n`);
  const connected = await waitForEvent(
    client,
    created.session.id,
    0,
    (event) => event.type === "runtime.connected",
    (event) => printSessionProgress(event, json, verbose),
    90_000,
  );
  const turn = await client.createTurn(
    created.session.id,
    prompt,
    idempotencyKey,
  );
  let streamed = false;
  let streamedText = "";
  let completedText = "";
  const completed = await waitForEvent(
    client,
    created.session.id,
    connected.cursor,
    (event) => event.type === "turn.completed" || event.type === "turn.failed",
    (event) => {
      if (event.type === "message.delta") {
        streamed = true;
        const text = String(event.data.text ?? "");
        streamedText += text;
        if (!json) process.stdout.write(text);
      } else if (
        event.type === "message.completed" &&
        typeof event.data.text === "string"
      ) {
        completedText = event.data.text;
      } else {
        printSessionProgress(event, json, verbose);
      }
    },
    180_000,
  );
  if (!json && !streamed && completedText) process.stdout.write(completedText);
  if (!json && (!process.stdout.isTTY || streamed || completedText)) {
    process.stdout.write("\n");
  }
  if (completed.event.type === "turn.failed") {
    throw new Error(
      String(completed.event.data.message ?? "Agent turn failed"),
    );
  }
  if (!keep) {
    await client.suspendSession(created.session.id).catch(() => undefined);
  }
  return {
    sessionId: created.session.id,
    turnId: turn.turnId,
    agentId: created.deployment?.agentId ?? agent,
    deploymentId: created.deployment?.id,
    ...(memory ? { memory } : {}),
    status: "completed",
    output: streamedText || completedText || undefined,
  };
}

function printMemoryBindings(
  memory: MemoryBindings | undefined,
  documents: EnsuredMemoryDocument[],
): string {
  if (!memory) return "";
  return Object.entries(memory)
    .map(([resource, binding]) => {
      if (binding.scope === "collection") {
        return `Memory:     ${resource} (collection, read)\n`;
      }
      const ensured = documents.find(
        (document) =>
          document.resource === resource && document.id === binding.id,
      );
      const state = ensured
        ? ensured.created
          ? ", created"
          : ", existing"
        : "";
      return `Memory:     ${resource}/${binding.id} (${binding.access ?? "read-write"}${state})\n`;
    })
    .join("");
}

export async function runCommand(
  command: string,
  rawArgs: string[],
  globals: GlobalOptions,
): Promise<void> {
  const args = [...rawArgs];

  if (command === "template" && args[0] === "validate") {
    args.shift();
    const repositoryUrl = option(args, "--repository-url");
    const appUrl = option(args, "--app-url");
    const directory = args.shift() ?? process.cwd();
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const manifest = await readTemplateManifest(directory);
    const deployUrl = repositoryUrl
      ? templateDeployUrl(repositoryUrl, appUrl)
      : undefined;
    if (globals.json) {
      printJSON({ file: "oc-template.toml", manifest, deployUrl });
    } else {
      process.stdout.write(
        `Valid template: ${manifest.template.name}\n` +
          (deployUrl ? `Deploy URL: ${deployUrl}\n` : ""),
      );
    }
    return;
  }

  if (command === "template" && args[0] === "build") {
    args.shift();
    const output = option(args, "--output");
    const directory = args.shift() ?? process.cwd();
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const bundle = await buildTemplateProject(directory);
    const serialized = `${JSON.stringify(bundle)}\n`;
    if (output) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(output, serialized, { mode: 0o600 });
      if (!globals.json)
        process.stdout.write(`Built template bundle: ${output}\n`);
    } else {
      process.stdout.write(serialized);
    }
    return;
  }

  const config = await resolveConfig(globals);
  const client = new OpenComputerClient(config, globals.idempotencyKey);

  if (command === "project" && args[0] === "clone") {
    args.shift();
    const directory = option(args, "--directory");
    const projectId = args.shift();
    if (!projectId || args.length) {
      throw new Error(
        "Usage: opencomputer project clone <project-id> [--directory <path>]",
      );
    }
    const project = (await client.projects()).find(
      (candidate) => candidate.id === projectId,
    );
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const checkout = await materializeProjectArchive({
      response: await client.projectSourceArchive(project.id),
      directory: directory ?? project.slug,
    });
    const binding = await ensureProjectBinding(
      client,
      config,
      checkout.directory,
      { project: project.id, persist: true },
    );
    if (globals.json) printJSON({ checkout, binding });
    else {
      process.stdout.write(
        `Cloned ${binding.projectName} (${binding.projectId}).\n\n` +
          `Next:\n  cd ${checkout.directory}\n  npm install\n` +
          `  npm run deploy -- --watch --api-url ${config.apiUrl}\n`,
      );
    }
    return;
  }

  if (command === "push") {
    const ref = args.shift();
    if (args.length) throw new Error("Usage: opencomputer push [<ref>]");
    const credential = await client.automationsRepositoryCredential();
    pushToAutomationsRepository({
      credential,
      directory: process.cwd(),
      ...(ref ? { ref } : {}),
    });
    if (globals.json) printJSON({ remoteUrl: credential.remoteUrl });
    else process.stdout.write(`Pushed to ${credential.remoteUrl}\n`);
    return;
  }

  if (command === "template") {
    const action = args.shift();
    if (action === "clone") {
      const commitSha = option(args, "--commit");
      const project = option(args, "--project");
      const directory = option(args, "--directory");
      const repositoryUrl = args.shift();
      if (!repositoryUrl || !commitSha || !project || args.length) {
        throw new Error(
          "Usage: opencomputer template clone <repository-url> --commit <sha> --project <id> [--directory <path>]",
        );
      }
      const normalized = normalizeTemplateRepositoryUrl(repositoryUrl);
      const checkout = await materializeTemplateCheckout(
        normalized,
        commitSha,
        directory,
      );
      const binding = await ensureProjectBinding(
        client,
        config,
        checkout.directory,
        { project, persist: true },
      );
      if (globals.json) printJSON({ checkout, binding });
      else {
        process.stdout.write(
          `Cloned ${normalized}@${commitSha.slice(0, 12)}\n` +
            `Linked to ${binding.projectName} (${binding.projectId}).\n\n` +
            `Next:\n  cd ${checkout.directory}\n  npm install\n  npm run deploy -- --watch\n`,
        );
      }
      return;
    }
    if (action !== "deploy") {
      throw new Error("Usage: opencomputer template <deploy|clone> ...");
    }
    const projectNameOption = option(args, "--project-name");
    const directoryOption = option(args, "--directory");
    const confirmed = flag(args, "--yes");
    const refresh = flag(args, "--refresh");
    const repositoryUrl = args.shift();
    if (!repositoryUrl) {
      throw new Error("A GitHub repository URL is required");
    }
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const inspection = await client.inspectTemplate(
      normalizeTemplateRepositoryUrl(repositoryUrl),
      { refresh },
    );
    if (!globals.json) {
      process.stdout.write(
        `\n${inspection.template.name}\n${inspection.template.description}\n` +
          `Source: ${inspection.repository.fullName}@${inspection.repository.commitSha.slice(0, 12)}\n` +
          `Agents: ${inspection.agents.map((agent) => agent.name).join(", ")}\n\n`,
      );
    }
    if (inspection.requirements.connections.length) {
      throw new Error(
        "This template needs an interactive provider connection. Open its deploy URL in the dashboard to continue.",
      );
    }
    const requiredSecrets = inspection.requirements.secrets.filter(
      (requirement) => requirement.required !== false,
    );
    if (!process.stdin.isTTY && requiredSecrets.length) {
      throw new Error(
        `Secret ${requiredSecrets[0]!.name} requires an interactive terminal; secret values are never accepted as command-line arguments`,
      );
    }
    if ((!process.stdin.isTTY || !process.stdout.isTTY) && !projectNameOption) {
      throw new Error("--project-name is required in non-interactive mode");
    }
    const terminal =
      process.stdin.isTTY && process.stdout.isTTY
        ? createInterface({ input: process.stdin, output: process.stdout })
        : undefined;
    let projectName =
      projectNameOption ??
      inspection.template.defaultProjectName ??
      inspection.template.name;
    if (terminal && !projectNameOption) {
      projectName =
        (await terminal.question(`Project name [${projectName}]: `)).trim() ||
        projectName;
    }
    if (terminal && !confirmed) {
      const answer = (await terminal.question("Create this project? [y/N] "))
        .trim()
        .toLowerCase();
      if (answer !== "y" && answer !== "yes") {
        terminal.close();
        throw new Error("Template deployment cancelled");
      }
    }
    const checkout = await materializeTemplateCheckout(
      inspection.repository.url,
      inspection.repository.commitSha,
      directoryOption ?? defaultTemplateDirectory(inspection.repository.url),
    );
    const runtimeValues = new Map<string, string>();
    for (const requirement of inspection.requirements.runtimeVariables) {
      if (!terminal) {
        if (requirement.required) {
          throw new Error(
            `Runtime variable ${requirement.name} requires an interactive terminal`,
          );
        }
        continue;
      }
      const hint = requirement.example ? ` [${requirement.example}]` : "";
      const value =
        (await terminal.question(`${requirement.name}${hint}: `)).trim() ||
        requirement.example ||
        "";
      if (requirement.required && !value) {
        terminal.close();
        throw new Error(`${requirement.name} is required`);
      }
      if (value) runtimeValues.set(requirement.name, value);
    }
    terminal?.close();
    const installation = await client.createTemplateInstallation({
      inspectionId: inspection.id,
      projectName,
      idempotencyKey: crypto.randomUUID(),
    });
    const installedProject = (await client.projects()).find(
      (candidate) => candidate.id === installation.projectId,
    );
    const installedEnvironment = workingEnvironment(
      installedProject ? projectEnvironmentMode(installedProject) : "legacy",
    );
    const installationAgentId = (localAgentId?: string) =>
      !localAgentId || localAgentId === inspection.agents[0]?.id
        ? installation.projectAgentId
        : `${installation.projectAgentId}--${localAgentId}`;
    for (const requirement of requiredSecrets) {
      process.stderr.write(`${requirement.name}\n`);
      const value = await readTemplateSecretValue();
      await client.putSecret({
        projectId: installation.projectId,
        name: requirement.name,
        value,
        environment: installedEnvironment,
        agentId: installationAgentId(requirement.agentId),
        allowedOrigins: requirement.allowedOrigins,
      });
    }
    for (const requirement of inspection.requirements.runtimeVariables) {
      const value = runtimeValues.get(requirement.name);
      if (!value) continue;
      await client.putRuntimeVariable({
        projectId: installation.projectId,
        name: requirement.name,
        value,
        environment: installedEnvironment,
        agentId: installationAgentId(requirement.agentId),
      });
    }
    let current = await client.finalizeTemplateInstallation(installation.id);
    const deadline = Date.now() + 10 * 60_000;
    while (
      !["ready", "failed"].includes(current.state) &&
      Date.now() < deadline
    ) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
      current = await client.templateInstallation(current.id);
      if (!globals.json)
        process.stderr.write(`Template installation: ${current.state}\r`);
    }
    if (current.state === "failed") {
      throw new Error(current.error?.message ?? "Template installation failed");
    }
    if (current.state !== "ready") {
      throw new Error(
        `Template installation is still ${current.state}; ${current.projectUrl}`,
      );
    }
    const binding = await ensureProjectBinding(
      client,
      config,
      checkout.directory,
      { project: current.projectId, persist: true },
    );
    if (globals.json) printJSON({ installation: current, checkout, binding });
    else {
      process.stdout.write(
        `\nReady: ${current.projectUrl}\n` +
          `Local: ${checkout.directory}\n\n` +
          `Next:\n  cd ${checkout.directory}\n  npm install\n  npm run deploy -- --watch\n`,
      );
    }
    return;
  }

  if (command === "login") {
    const identity = await login(config, {
      noBrowser: flag(args, "--no-browser"),
      force: flag(args, "--force"),
    });
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    if (globals.json) printJSON(identity);
    else {
      process.stdout.write(
        `Logged in as ${identity.email ?? identity.user_id ?? "user"}\n` +
          `Organization: ${identity.org_name ?? identity.org_id}\n`,
      );
    }
    return;
  }

  if (command === "logout") {
    const localOnly = flag(args, "--local");
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    await logout(config, localOnly);
    if (globals.json) printJSON({ status: "logged_out", localOnly });
    else
      process.stdout.write(
        localOnly ? "Local login cleared.\n" : "Logged out.\n",
      );
    return;
  }

  if (command === "whoami") {
    const identity = await client.whoami();
    if (globals.json) printJSON(identity);
    else {
      process.stdout.write(
        `User          ${identity.email ?? identity.user_id ?? "—"}\n` +
          `Organization  ${identity.org_name ?? "—"}\n` +
          `Org ID        ${identity.org_id}\n` +
          `API           ${config.apiUrl}\n`,
      );
    }
    return;
  }

  if (command === "billing" || command === "credits") {
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const status = await client.credits(true);
    if (globals.json) printJSON(status);
    else if (!status) {
      process.stdout.write(
        `This organization is not on prepaid credits. Manage billing at ${config.apiUrl}/billing\n`,
      );
    } else process.stdout.write(formatBilling(status));
    return;
  }

  if (command === "upgrade") {
    // `max` and `pro` are both accepted (older scripts say `pro`); both open
    // the one plan on sale, Max.
    const requested = args.shift() ?? "max";
    if (requested !== "pro" && requested !== "max") {
      throw new Error("Usage: opencomputer upgrade [max]");
    }
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const plan = UPGRADE_PLAN;
    const status = await fetchCredits(client);
    const url = upgradeUrlFor(status, config.apiUrl, plan);
    if (globals.json) {
      printJSON({ plan, url, credits: creditsSummary(status) });
    } else if (status?.usagePlan === plan) {
      process.stdout.write(`This organization is already on Max. Manage billing at ${status.billingUrl}\n`);
    } else {
      process.stdout.write(
        `Open this link to upgrade to ${upgradePlanLabel(status)}` +
          `:\n\n  ${url}\n\nCheckout completes in the browser; the CLI resumes working as soon as the plan is active.\n`,
      );
    }
    return;
  }

  if (command === "init") {
    const spa = flag(args, "--spa");
    const agentOnly = flag(args, "--agent-only");
    if (spa && agentOnly) {
      throw new Error("Choose either --spa or --agent-only");
    }
    const directory = args.shift();
    if (!directory) {
      throw new Error("Usage: opencomputer init <directory|.>");
    }
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    await assertStarterTarget(directory);
    const initialized = await initializeAgentProject(directory, undefined, {
      spa,
    });
    if (globals.json) printJSON(initialized);
    else {
      const enterDirectory = directory === "." ? "" : `  cd ${directory}\n`;
      process.stdout.write(
        `Created the ${initialized.manifest.name} OpenComputer app\n` +
          `Directory: ${initialized.root}\n` +
          `Project:   link explicitly with --project or --create-project\n` +
          `Agents:    opencomputer/\n` +
          (spa
            ? `Web app:   src/ (separate lifecycle)\n\n`
            : `App:       agent only\n\n`) +
          `Next:\n` +
          enterDirectory +
          `  npm install\n` +
          `  npm run deploy -- --watch  # deploy on every change\n` +
          (spa
            ? `  npm run dev:web             # optional local web app\n`
            : ""),
      );
    }
    return;
  }

  if (command === "agents") {
    const agents = await client.agents();
    if (globals.json) printJSON(agents);
    else if (!agents.length) {
      process.stdout.write(
        "No agents deployed. Run `opencomputer init <directory>` to get started.\n",
      );
    } else {
      for (const agent of agents) {
        const name = agent.name?.trim() || agent.id;
        const alias = agent.activeAlias?.trim() || "—";
        const deploymentCount = agent.deploymentCount ?? 0;
        process.stdout.write(
          `${name.padEnd(24)} ${alias.padEnd(12)} ${deploymentCount} deployment${deploymentCount === 1 ? "" : "s"}\n` +
            `${"".padEnd(25)}${agent.id}\n`,
        );
      }
    }
    return;
  }

  if (command === "doctor") {
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const root = await findOpenComputerProjectRoot(process.cwd());
    const result = await doctorProject(root);
    if (!result.ok) {
      if (!globals.json) printDoctor(result, false);
      throw new CLIError(
        "doctor_failed",
        "Local project diagnostics failed.",
        "Fix the reported errors and rerun `opencomputer doctor --json`.",
        result,
      );
    }
    printDoctor(result, globals.json);
    return;
  }

  if (command === "link") {
    const project = option(args, "--project");
    const createProjectName = option(args, "--create-project");
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const root = await findOpenComputerProjectRoot(process.cwd());
    const binding = await ensureProjectBinding(client, config, root, {
      project,
      createProjectName,
      persist: true,
    });
    if (globals.json) printJSON(binding);
    else {
      process.stdout.write(
        `Linked this app to ${binding.projectName} (${binding.projectId})` +
          (binding.environmentMode === "single"
            ? ".\n"
            : " (legacy Development/Production project).\n"),
      );
    }
    return;
  }

  if (command === "deploy") {
    const watch = flag(args, "--watch");
    const requestedAlias = option(args, "--alias");
    const project = option(args, "--project");
    const createProjectName = option(args, "--create-project");
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const root = await findOpenComputerProjectRoot(process.cwd());
    if (!root) {
      throw new Error(
        "No OpenComputer project found. Run `opencomputer init <directory>` first.",
      );
    }
    const diagnosis = await doctorProject(root);
    if (!diagnosis.ok) {
      throw new CLIError(
        "doctor_failed",
        "Deploy stopped because local project diagnostics failed.",
        "Run `opencomputer doctor --json`, fix the errors, and deploy again.",
        diagnosis,
      );
    }
    if (watch) {
      // Before a project can be created, only the legacy rule is knowable;
      // an existing project's mode is checked once it is resolved.
      if (
        createProjectName &&
        requestedAlias &&
        requestedAlias !== "development"
      ) {
        throw new Error(
          "--watch deploys only to development; omit --alias or use --alias development",
        );
      }
      await runDeploymentWatch(
        client,
        config,
        root,
        { project, createProjectName },
        { requestedAlias },
      );
      return;
    }
    if (createProjectName) {
      throw new Error(
        "--create-project requires --watch or `opencomputer link`",
      );
    }
    const binding = await ensureProjectBinding(client, config, root, {
      project,
    });
    const alias = deploymentAlias(requestedAlias, binding.environmentMode);
    process.stderr.write(
      describeResolution({
        binding,
        localIds: diagnosis.resolution.agents.map((agent) => agent.localId),
        ...(binding.environmentMode === "legacy" ? { alias } : {}),
      }),
    );
    const results = await publishProjectDeployment(
      client,
      root,
      binding,
      alias,
    );
    for (const { built } of results) {
      process.stderr.write(
        `Built ${built.agentId} in ${String(built.elapsedMs)}ms\n`,
      );
    }
    if (globals.json) printJSON(results.map(({ deployment }) => deployment));
    else {
      for (const { deployment } of results) {
        process.stdout.write(
          `Deployed ${deployment.agentId}@${deployment.alias}\n` +
            `Deployment: ${deployment.id}\n` +
            `Source ID:  opencomputer.toml\n`,
        );
      }
    }
    return;
  }

  if (command === "run") {
    const keep = flag(args, "--keep");
    const agent = args.shift();
    const prompt = args.join(" ").trim();
    if (!agent || !prompt) {
      throw new Error("Usage: opencomputer run <agent> <prompt>");
    }
    const result = await runAgent(
      client,
      agent,
      prompt,
      keep,
      globals.json,
      globals.verbose === true,
      globals.idempotencyKey,
    );
    const credits = await fetchCredits(client, true);
    if (globals.json) {
      const summary = creditsSummary(credits);
      printJSON(
        summary
          ? { ...(result as Record<string, unknown>), credits: summary }
          : result,
      );
    } else {
      process.stderr.write(creditsFooter(credits));
    }
    return;
  }

  if (command === "dev") {
    const project = option(args, "--project");
    const createProjectName = option(args, "--create-project");
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    process.stderr.write(
      "`opencomputer dev` is deprecated. Use `opencomputer deploy --watch`; start any web app separately.\n",
    );
    const root = await findOpenComputerProjectRoot(process.cwd());
    const diagnosis = await doctorProject(root);
    if (!diagnosis.ok) {
      throw new CLIError(
        "doctor_failed",
        "Deploy stopped because local project diagnostics failed.",
        "Run `opencomputer doctor --json`, fix the errors, and deploy again.",
        diagnosis,
      );
    }
    await runCloudDevelopment(client, config, root, {
      project,
      createProjectName,
    });
    return;
  }

  if (command === "secrets" || command === "secret") {
    const action = args.shift();
    const projectReference = option(args, "--project");
    const agentOption = option(args, "--agent");
    const environmentValue = option(args, "--environment");
    const project = await selectedProject(client, config, projectReference);
    const environment = environmentOption(
      environmentValue,
      project.environmentMode,
    );
    const agentId = agentOption
      ? agentOption === "current"
        ? project.agentId
        : agentOption
      : undefined;
    if (action === "list") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const secrets = await client.secrets({
        projectId: project.projectId,
        environment,
        ...(agentId ? { agentId } : {}),
      });
      if (globals.json) printJSON(secrets);
      else if (!secrets.length) process.stdout.write("No secrets.\n");
      else {
        for (const secret of secrets) {
          process.stdout.write(
            `${secret.name.padEnd(28)} ${secret.environment.padEnd(12)} ` +
              `${(secret.agentId ?? "project").padEnd(24)} ` +
              `${secret.allowedOrigins.join(", ")}\n`,
          );
        }
      }
      return;
    }
    const name = args.shift();
    if (!name) {
      throw new Error("Use `opencomputer secrets set|list|remove <name>`.");
    }
    if (action === "set") {
      const explicitOrigins = options(args, "--allow-origin");
      const valueStdin = flag(args, "--value-stdin");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      let allowedOrigins = explicitOrigins;
      if (!allowedOrigins.length) {
        const built = await buildAgentArtifact(await requireAgentRoot());
        allowedOrigins = built.httpConnections
          .filter((connection) =>
            Object.values(connection.headers).some(
              (value) => typeof value !== "string" && value.name === name,
            ),
          )
          .flatMap((connection) => [
            connection.origin,
            ...(connection.redirectOrigins ?? []).map(
              (redirect) => redirect.origin,
            ),
          ]);
      }
      allowedOrigins = [...new Set(allowedOrigins)];
      if (!allowedOrigins.length) {
        throw new Error(
          `No connection uses ${name}. Pass --allow-origin https://api.example.com.`,
        );
      }
      const secret = await client.putSecret({
        projectId: project.projectId,
        name,
        value: await readStdinValue(valueStdin),
        environment,
        ...(agentId ? { agentId } : {}),
        allowedOrigins,
      });
      if (globals.json) printJSON(secret);
      else {
        process.stdout.write(
          `Set ${secret.name} for ${secret.agentId ?? "project"} ` +
            `(${secret.environment}); allowed for ${secret.allowedOrigins.join(", ")}.\n`,
        );
      }
      return;
    }
    if (action === "remove" || action === "delete") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      await client.deleteSecret({
        projectId: project.projectId,
        name,
        environment,
        ...(agentId ? { agentId } : {}),
      });
      if (globals.json) printJSON({ deleted: true, name });
      else process.stdout.write(`Removed ${name}.\n`);
      return;
    }
    throw new Error("Use `opencomputer secrets set`, `list`, or `remove`.");
  }

  /**
   * Which service a connected account is for.
   *
   * The listing reports the PROVIDER — `google` covers gmail, calendar, drive
   * and sheets — but the disconnect route wants the service. The grant's scopes
   * are what distinguish them.
   */
  function serviceOfConnection(connection: {
    provider: string;
    scopes?: string[];
  }): string {
    if (connection.provider === "github") return "github";
    if (connection.provider === "linear") return "linear";
    const scopes = (connection.scopes ?? []).join(" ");
    if (scopes.includes("/auth/calendar")) return "calendar";
    if (scopes.includes("/auth/spreadsheets")) return "sheets";
    if (scopes.includes("/auth/drive")) return "drive";
    return "gmail";
  }

  if (command === "github") {
    const action = args.shift();
    const projectReference = option(args, "--project");
    const project = await selectedProject(client, config, projectReference);

    if (action === "status" || action === undefined) {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const status = await client.githubStatus(project.projectId);
      if (globals.json) {
        printJSON(status);
        return;
      }
      for (const entry of status.environments) {
        const installation = entry.installation;
        process.stdout.write(
          `${entry.environment.padEnd(12)} ${entry.state.padEnd(14)}` +
            (installation
              ? ` @${installation.accountLogin} (${installation.repositorySelection} repositories)`
              : "") +
            "\n",
        );
      }
      if (
        status.environments.every((entry) => entry.state === "not_connected")
      ) {
        process.stdout.write(
          "Connect the managed GitHub App with `opencomputer github connect`.\n",
        );
      }
      return;
    }

    if (action === "connect") {
      const environments = githubEnvironments(
        option(args, "--environment"),
        project.environmentMode,
      );
      const connectionSelector = option(args, "--connection");
      const forceNew = flag(args, "--new");
      const noWait = flag(args, "--no-wait");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      validateGitHubConnectionChoice(forceNew, connectionSelector);

      const current = await client.githubStatus(project.projectId);
      if (!forceNew && githubEnvironmentsConnected(current, environments)) {
        if (globals.json) printJSON(current);
        else {
          process.stdout.write(
            `The managed GitHub App is already connected for ${environments.join(" and ")}.\n`,
          );
        }
        return;
      }

      const installation = forceNew
        ? undefined
        : selectGitHubInstallation(current.connections, connectionSelector);
      if (installation) {
        const missing = environments.filter(
          (environment) =>
            !current.environments.some(
              (entry) =>
                entry.environment === environment && entry.state === "active",
            ),
        );
        for (const environment of missing) {
          await client.attachGitHub({
            projectId: project.projectId,
            environment,
            connectionId: installation.id,
          });
        }
        const attached = await client.githubStatus(project.projectId);
        if (globals.json) printJSON(attached);
        else {
          process.stdout.write(
            `Attached @${installation.accountLogin} to ${missing.join(" and ")}.\n`,
          );
        }
        return;
      }

      const result = await client.connectGitHub({
        projectId: project.projectId,
        environments,
      });
      if (globals.json) {
        printJSON(result);
        return;
      }
      process.stdout.write(
        "Install or configure the managed OpenComputer GitHub App by opening:\n\n" +
          `  ${result.installUrl}\n\n` +
          `It will be attached to ${environments.join(" and ")} for this project.\n`,
      );
      if (noWait) {
        process.stdout.write(
          "Run `opencomputer github status` after completing the GitHub flow.\n",
        );
        return;
      }

      const deadline = Date.now() + 10 * 60_000;
      process.stdout.write("Waiting for GitHub… (Ctrl-C to stop)\n");
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        try {
          const status = await client.githubStatus(project.projectId);
          if (githubEnvironmentsConnected(status, environments)) {
            process.stdout.write(
              `Connected the managed GitHub App for ${environments.join(" and ")}.\n`,
            );
            return;
          }
        } catch {
          // Keep waiting across transient status failures.
        }
      }
      process.stdout.write(
        "GitHub is not connected yet. Complete the browser flow, then run `opencomputer github status`.\n",
      );
      return;
    }

    throw new Error(
      "Use `opencomputer github status` or `opencomputer github connect`.",
    );
  }

  if (command === "connection" || command === "connections") {
    // Accounts the platform holds an OAuth credential for. Nothing secret
    // passes through here: `add` returns a link for the account's owner to
    // open, and the token is minted and refreshed server-side.
    const action = args.shift();

    const findConnection = async (target: string, service?: string) => {
      const connections = await client.serviceConnections();
      let matches = connections.filter(
        (connection) => connection.label === target || connection.id === target,
      );
      if (service) {
        matches = matches.filter(
          (connection) => serviceOfConnection(connection) === service,
        );
      }
      if (!matches.length) {
        throw new Error(
          `No connection named ${JSON.stringify(target)}${service ? ` for ${service}` : ""}. ` +
            `Run \`opencomputer connection list\` to see them.`,
        );
      }
      if (matches.length > 1) {
        const services = [...new Set(matches.map(serviceOfConnection))];
        throw new Error(
          `${matches.length} connections use the alias ${JSON.stringify(target)}` +
            (services.length > 1
              ? ` — add --service <${services.join("|")}> to choose one.`
              : `. Use the connection id instead; \`opencomputer connection list\` shows them.`),
        );
      }
      return matches[0]!;
    };

    if (action === "add" || action === "connect") {
      const service = args.shift();
      if (service === "github") {
        throw new Error(
          "GitHub agent access uses the managed GitHub App. Run `opencomputer github connect`.",
        );
      }
      if (
        !service ||
        !SERVICE_CONNECTIONS.includes(
          service as (typeof SERVICE_CONNECTIONS)[number],
        )
      ) {
        throw new Error(
          `Use \`opencomputer connection add <${SERVICE_CONNECTIONS.join("|")}>\``,
        );
      }
      const label = option(args, "--alias") ?? option(args, "--label");
      const noWait = flag(args, "--no-wait");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const result = await client.linkServiceConnection({ service, label });
      // --json is for scripting, where blocking for a consent that may never
      // come is the wrong default.
      if (globals.json) {
        printJSON(result);
        return;
      }
      if (!result.authorizationUrl) {
        process.stdout.write(
          `${service} is already connected as ${result.label}.\n`,
        );
        return;
      }
      // Deliberately not opened for you: the account often belongs to someone
      // else, and this runs on servers and in CI as readily as on a laptop.
      process.stdout.write(
        `Connect ${service} as "${result.label}" by opening:\n\n  ${result.authorizationUrl}\n\n`,
      );
      if (noWait) {
        process.stdout.write(
          `Run \`opencomputer connection list\` once it has been authorized.\n`,
        );
        return;
      }

      // Poll the status route rather than the listing: only the status route
      // reconciles, so a listing can report `pending` long after the consent
      // completed. Without this, "did it work?" has no reliable answer.
      const deadline = result.expiresAt
        ? Date.parse(result.expiresAt)
        : Date.now() + 5 * 60_000;
      process.stdout.write("Waiting for authorization… (Ctrl-C to stop)\n");
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        let status: string | undefined;
        try {
          status = (
            await client.serviceConnectionStatus({
              service,
              label: result.label,
            })
          ).status;
        } catch {
          // A transient failure mid-consent should not end the wait; the
          // deadline is what ends it.
          continue;
        }
        if (status === "connected") {
          process.stdout.write(`Connected ${service} as "${result.label}".\n`);
          return;
        }
      }
      process.stdout.write(
        `Still not authorized. The link may have expired — run ` +
          `\`opencomputer connection list\` to check, or add it again.\n`,
      );
      return;
    }

    if (action === "list" || action === "ls" || action === undefined) {
      const projectReference = option(args, "--project");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      if (projectReference) {
        const project = await selectedProject(
          client,
          config,
          projectReference === "current" ? undefined : projectReference,
        );
        const attachments = await client.projectServiceConnections(
          project.projectId,
        );
        if (globals.json) {
          printJSON(attachments);
          return;
        }
        if (!attachments.length) {
          process.stdout.write("No service connections are attached to this project.\n");
          return;
        }
        for (const attachment of attachments) {
          process.stdout.write(
            `${attachment.label.padEnd(18)} ${attachment.provider.padEnd(7)} ` +
              `${attachment.connection.status.padEnd(10)} ` +
              `${(attachment.connection.displayName ?? "").padEnd(26)} ${attachment.connectionId}\n`,
          );
        }
        return;
      }
      const listed = await client.serviceConnections();
      // The listing route does not re-check with the provider, so an account
      // authorized minutes ago can still read `pending`. The status route does
      // reconcile, so ask it about the pending ones — and only those, so a
      // settled list costs nothing extra.
      const connections = await Promise.all(
        listed.map(async (connection) => {
          if (connection.status === "connected") return connection;
          try {
            const live = await client.serviceConnectionStatus({
              service: serviceOfConnection(connection),
              label: connection.label,
            });
            return { ...connection, status: live.status };
          } catch {
            return connection;
          }
        }),
      );
      if (globals.json) {
        printJSON(connections);
        return;
      }
      if (!connections.length) {
        process.stdout.write(
          "No connected accounts. Add one with `opencomputer connection add gmail`.\n",
        );
        return;
      }
      for (const connection of connections) {
        // The id is here because removing through the API needs it — the docs
        // say to take it "from the listing", and without this that is only
        // true of --json.
        process.stdout.write(
          `${connection.label.padEnd(18)} ${connection.provider.padEnd(7)} ` +
            `${connection.status.padEnd(10)} ` +
            `${(connection.displayName ?? "").padEnd(26)} ${connection.id}\n`,
        );
      }
      return;
    }

    if (action === "status") {
      const target = args.shift();
      if (!target) {
        throw new Error(
          "Use `opencomputer connection status <alias|connection-id>`",
        );
      }
      const service = option(args, "--service");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const connection = await findConnection(target, service);
      const resolved = service ?? serviceOfConnection(connection);
      const status = await client.serviceConnectionStatus({
        service: resolved,
        label: connection.label,
      });
      if (globals.json) printJSON({ ...connection, ...status });
      else
        process.stdout.write(
          `${connection.label} (${resolved}): ${status.status}\n`,
        );
      return;
    }

    if (action === "reconnect") {
      const target = args.shift();
      if (!target) {
        throw new Error(
          "Use `opencomputer connection reconnect <alias|connection-id>`",
        );
      }
      const service = option(args, "--service");
      const noWait = flag(args, "--no-wait");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const connection = await findConnection(target, service);
      const resolved = service ?? serviceOfConnection(connection);
      const result = await client.linkServiceConnection({
        service: resolved,
        label: connection.label,
        reconnect: true,
      });
      if (globals.json) {
        printJSON(result);
        return;
      }
      process.stdout.write(
        `Reconnect ${resolved} as "${connection.label}" by opening:\n\n  ${result.authorizationUrl}\n\n`,
      );
      if (noWait) return;
      const deadline = result.expiresAt
        ? Date.parse(result.expiresAt)
        : Date.now() + 5 * 60_000;
      process.stdout.write("Waiting for authorization… (Ctrl-C to stop)\n");
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        try {
          const status = await client.serviceConnectionStatus({
            service: resolved,
            label: connection.label,
          });
          if (status.status === "connected") {
            process.stdout.write(
              `Reconnected ${resolved} as "${connection.label}".\n`,
            );
            return;
          }
        } catch {
          // Keep waiting through transient reconciliation errors.
        }
      }
      process.stdout.write(
        "Still not authorized. Run `opencomputer connection status " +
          `${connection.label} --service ${resolved}\` to check.\n`,
      );
      return;
    }

    if (action === "attach" || action === "detach") {
      const target = args.shift();
      if (!target) {
        throw new Error(
          `Use \`opencomputer connection ${action} <alias|connection-id>\``,
        );
      }
      const service = option(args, "--service");
      const projectReference = option(args, "--project");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const connection = await findConnection(target, service);
      const project = await selectedProject(
        client,
        config,
        projectReference === "current" ? undefined : projectReference,
      );
      if (action === "attach") {
        const attachment = await client.attachProjectServiceConnection({
          projectId: project.projectId,
          connectionId: connection.id,
        });
        if (globals.json) printJSON(attachment);
        else
          process.stdout.write(
            `Attached ${connection.label} (${serviceOfConnection(connection)}) to project ${project.projectId}.\n`,
          );
      } else {
        await client.detachProjectServiceConnection({
          projectId: project.projectId,
          connectionId: connection.id,
        });
        if (globals.json)
          printJSON({ detached: connection.id, projectId: project.projectId });
        else
          process.stdout.write(
            `Detached ${connection.label} (${serviceOfConnection(connection)}) from project ${project.projectId}.\n`,
          );
      }
      return;
    }

    // The organization's computer (work 080): Slack threads use only the
    // connections people grant it. From here, an admin grants their own
    // connection to everyone; thread and personal grants are made in Slack.
    if (action === "grants") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const attachments = await client.computerServiceConnections();
      if (globals.json) {
        printJSON(attachments);
        return;
      }
      if (!attachments.length) {
        process.stdout.write("No connections are granted to the computer.\n");
        return;
      }
      for (const attachment of attachments) {
        const audience =
          attachment.scope === "everyone"
            ? "everyone"
            : `${attachment.scope} ${attachment.subject}`;
        process.stdout.write(
          `${attachment.label.padEnd(18)} ${attachment.service.padEnd(8)} ` +
            `${audience.padEnd(26)} ${attachment.connectionId}\n`,
        );
      }
      return;
    }

    if (action === "grant" || action === "revoke") {
      const target = args.shift();
      if (!target) {
        throw new Error(
          action === "grant"
            ? "Use `opencomputer connection grant <alias|connection-id>`"
            : "Use `opencomputer connection revoke <alias|connection-id> [--everyone | --session <key> | --user <slack-user-id>]`",
        );
      }
      const service = option(args, "--service");
      // Revoke names one grant; the connection's other grants stay.
      const everyone = action === "revoke" && flag(args, "--everyone");
      const session = action === "revoke" ? option(args, "--session") : undefined;
      const user = action === "revoke" ? option(args, "--user") : undefined;
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      if ([everyone, session, user].filter(Boolean).length > 1) {
        throw new Error("Choose one grant to revoke: --everyone, --session <key> or --user <slack-user-id>");
      }
      const connection = await findConnection(target, service);
      const resolved = service ?? serviceOfConnection(connection);
      if (action === "grant") {
        // The computer reaches GitHub through its own app, never a person's.
        if (resolved === "github") {
          throw new Error("GitHub connections cannot be granted to the computer");
        }
        const attachment = await client.grantComputerServiceConnection(
          connection.id,
        );
        if (globals.json) printJSON(attachment);
        else
          process.stdout.write(
            `Granted ${connection.label} (${resolved}) to everyone on the computer.\n`,
          );
        return;
      }
      let grant: { scope: ComputerServiceAttachment["scope"]; subject: string };
      if (everyone) grant = { scope: "everyone", subject: "" };
      else if (session) grant = { scope: "session", subject: session };
      else if (user) grant = { scope: "user", subject: user };
      else {
        // No grant named: the connection's only grant, or the choices.
        const grants = (await client.computerServiceConnections()).filter(
          (attachment) => attachment.connectionId === connection.id,
        );
        if (!grants.length) {
          throw new Error(`${connection.label} (${resolved}) is not granted to the computer.`);
        }
        if (grants.length > 1) {
          throw new Error(
            `${connection.label} (${resolved}) has ${grants.length} grants; choose the one to revoke:\n` +
              grants
                .map((g) => `  opencomputer connection revoke ${connection.id} ${grantFlag(g.scope, g.subject)}`)
                .join("\n"),
          );
        }
        grant = { scope: grants[0]!.scope, subject: grants[0]!.subject };
      }
      await client.revokeComputerServiceConnection(connection.id, grant);
      const audience =
        grant.scope === "everyone" ? "everyone" : `${grant.scope} ${grant.subject}`;
      if (globals.json) printJSON({ revoked: connection.id, scope: grant.scope, subject: grant.subject });
      else
        process.stdout.write(
          `Revoked ${connection.label} (${resolved}) from ${audience} on the computer.\n`,
        );
      return;
    }

    // A call through a connection, for agents on the computer and scripts:
    // `connection fetch linear /graphql --data '{"query":"{ viewer { id } }"}'`.
    if (action === "fetch") {
      const service = args.shift();
      const path = args.shift();
      if (!service || !path) {
        throw new Error(
          "Use `opencomputer connection fetch <service> <path> [--method <m>] [--data <body>] [--header 'Name: value'] [--alias <name>]`",
        );
      }
      const data = option(args, "--data");
      const headers: Record<string, string> = {};
      for (const header of options(args, "--header")) {
        const colon = header.indexOf(":");
        if (colon < 1) throw new Error(`Invalid header ${JSON.stringify(header)}: use 'Name: value'`);
        headers[header.slice(0, colon).trim()] = header.slice(colon + 1).trim();
      }
      const method = option(args, "--method") ?? (data === undefined ? "GET" : "POST");
      const label = option(args, "--alias");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      if (data !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
      printJSON(
        await client.connectionFetch({
          service,
          path,
          method: method.toUpperCase(),
          ...(Object.keys(headers).length ? { headers } : {}),
          ...(data === undefined ? {} : { body: data }),
          ...(label ? { label } : {}),
        }),
      );
      return;
    }

    if (action === "remove" || action === "disconnect") {
      const target = args.shift();
      if (!target) {
        throw new Error(
          "Use `opencomputer connection remove <alias|connection-id>`",
        );
      }
      const service = option(args, "--service");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const connection = await findConnection(target, service);
      const resolved = service ?? serviceOfConnection(connection);
      await client.disconnectServiceConnection({
        service: resolved,
        connectionId: connection.id,
      });
      if (globals.json)
        printJSON({ removed: connection.id, label: connection.label });
      else process.stdout.write(`Removed ${connection.label} (${resolved}).\n`);
      return;
    }

    throw new Error(
      "Use `opencomputer connection connect|reconnect|list|status|attach|detach|grant|revoke|grants|fetch|remove`.",
    );
  }

  // The organization's model fallbacks (work 164): an ordered list per
  // provider, the first healthy one serving members without a subscription of
  // their own. Values are read hidden or from standard input, never printed.
  if (command === "computer" && args[0] === "memory") {
    args.shift();
    const action = args.shift();
    if (action === "git-credential") {
      // Called by git as the clone's credential helper; its protocol is on
      // stdin and stdout, so nothing else is printed.
      const operation = args.shift();
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      if (operation !== "get") return;
      process.stdout.write(
        gitCredentialResponse(
          operation,
          Buffer.concat(chunks).toString("utf8"),
          await client.memoryRepositoryCredential(),
        ),
      );
      return;
    }
    if (action === "clone") {
      const directory = option(args, "--directory") ?? "memory";
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const credential = await client.memoryRepositoryCredential();
      cloneMemoryRepository({ credential, directory, apiUrl: config.apiUrl });
      if (globals.json) printJSON({ remoteUrl: credential.remoteUrl, directory });
      else
        process.stdout.write(
          `Cloned the organization's memory into ${directory}.\n` +
            `Start at ${directory}/MEMORY.md; commit and \`git push\` to share an edit with every session.\n`,
        );
      return;
    }
    if (action === "remote") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const { remoteUrl } = await client.memoryRepositoryCredential();
      if (globals.json) printJSON({ remoteUrl });
      else process.stdout.write(`${remoteUrl}\n`);
      return;
    }
    throw new Error(
      "Usage: opencomputer computer memory <clone [--directory <path>]|remote>",
    );
  }

  if (command === "computer" && args[0] === "model-fallbacks") {
    args.shift();
    const action = args.shift();
    if (action === "list" || action === "show" || action === undefined) {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const fallbacks = await client.computerModelFallbacks();
      if (globals.json) printJSON({ fallbacks });
      else process.stdout.write(formatOrgFallbacks(fallbacks));
      return;
    }
    if (action === "add") {
      const provider = orgKeyProvider(option(args, "--provider"));
      const kind = orgFallbackKind(option(args, "--kind"));
      const label = option(args, "--label");
      const valueStdin = flag(args, "--value-stdin");
      if (args.length)
        throw new Error(
          `Unexpected argument: ${args[0]}. The value is read hidden or with --value-stdin, never from the command line.`,
        );
      const raw = valueStdin
        ? await readStdinValue(true)
        : await readTemplateSecretValue(
            kind === "subscription"
              ? "Claude setup token from `claude setup-token` (hidden): "
              : `${provider === "openai" ? "OpenAI" : "Anthropic"} API key (hidden): `,
          );
      const fallback = await client.addComputerModelFallback(provider, {
        kind,
        key: raw.trim(),
        ...(label ? { label } : {}),
      });
      if (globals.json) printJSON({ provider, fallback });
      else
        process.stdout.write(
          `Added ${fallback.label} (…${fallback.last4}) to the ${provider} fallbacks${fallback.health === "serving" ? "; it serves now" : ""}.\n`,
        );
      return;
    }
    if (action === "move") {
      const id = args.shift();
      const to = Number(option(args, "--to"));
      if (!id || !Number.isInteger(to) || to < 1 || args.length)
        throw new Error(COMPUTER_MODEL_FALLBACKS_USAGE);
      const all = await client.computerModelFallbacks();
      const provider = ORG_KEY_PROVIDERS.find((p) => all[p].some((f) => f.id === id));
      if (!provider) throw new Error(`No fallback ${id}.`);
      const fallbacks = await client.reorderComputerModelFallbacks(
        provider,
        movedOrder(all[provider].map((f) => f.id), id, to),
      );
      if (globals.json) printJSON({ provider, fallbacks });
      else process.stdout.write(formatOrgFallbacks({ ...all, [provider]: fallbacks }));
      return;
    }
    if (action === "rename") {
      const id = args.shift();
      const label = option(args, "--label");
      if (!id || !label || args.length) throw new Error(COMPUTER_MODEL_FALLBACKS_USAGE);
      const fallback = await client.renameComputerModelFallback(id, label);
      if (globals.json) printJSON({ fallback });
      else process.stdout.write(`Renamed ${id} to ${fallback.label}.\n`);
      return;
    }
    if (action === "remove") {
      const id = args.shift();
      if (!id || args.length) throw new Error(COMPUTER_MODEL_FALLBACKS_USAGE);
      await client.removeComputerModelFallback(id);
      if (globals.json) printJSON({ id, removed: true });
      else process.stdout.write(`Removed ${id}.\n`);
      return;
    }
    throw new Error(COMPUTER_MODEL_FALLBACKS_USAGE);
  }

  // The organization's model API keys on its computer: members without a
  // subscription of their own run on them. The key is read hidden or from
  // standard input and never printed; only its last four come back.
  if (command === "computer" && args[0] === "model-key") {
    args.shift();
    const action = args.shift();
    if (action === "show" || action === "list" || action === undefined) {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const keys = await client.computerModelKeys();
      if (globals.json) printJSON({ keys });
      else process.stdout.write(formatOrgModelKeys(keys));
      return;
    }
    if (action === "set") {
      const provider = orgKeyProvider(option(args, "--provider"));
      const valueStdin = flag(args, "--value-stdin");
      if (args.length)
        throw new Error(
          `Unexpected argument: ${args[0]}. The key is read hidden or with --value-stdin, never from the command line.`,
        );
      const raw = valueStdin
        ? await readStdinValue(true)
        : await readTemplateSecretValue(
            `${provider === "openai" ? "OpenAI" : "Anthropic"} API key (hidden): `,
          );
      const key = await client.setComputerModelKey(provider, raw.trim());
      if (globals.json) printJSON({ provider, key });
      else
        process.stdout.write(
          `Saved the organization's ${provider === "openai" ? "OpenAI" : "Anthropic"} key${key.set ? ` ending …${key.last4}` : ""}.\n`,
        );
      return;
    }
    if (action === "remove" || action === "clear") {
      const provider = orgKeyProvider(option(args, "--provider"));
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      await client.removeComputerModelKey(provider);
      if (globals.json) printJSON({ provider, removed: true });
      else
        process.stdout.write(
          `Removed the organization's ${provider === "openai" ? "OpenAI" : "Anthropic"} key.\n`,
        );
      return;
    }
    throw new Error(COMPUTER_MODEL_KEY_USAGE);
  }

  // `model` is the noun; `models` and `model-access` (the original name) are
  // aliases with identical behaviour.
  if (command === "model" || command === "models" || command === "model-access") {
    const action = args.shift();
    if (action === "connect") {
      const namedProvider = isModelAccessProvider(args[0]);
      const provider = consumeModelAccessProvider(args);
      if (provider === "claude" || provider === "codex") {
        // A connect code from the dashboard: connect the subscription to the
        // organization's computer (work 082). No OpenComputer login needed.
        const connect = takeModelConnectArgs(provider, args, {
          option: (name) => option(args, name),
          flag: (name) => flag(args, name),
        });
        if (connect.code !== undefined) {
          if (!namedProvider)
            throw new Error(
              "Usage: opencomputer model connect claude|codex --code <code>",
            );
          await connectComputerSubscription(
            provider,
            connect.code,
            connect.tokenStdin,
            client,
            globals,
          );
          return;
        }
      }
      // Local Codex-account OAuth: open a localhost callback
      // server, complete the flow in the user's browser, then relay the
      // credential to OpenComputer as a connected account. Nothing secret
      // is echoed or persisted locally.
      if (provider === "openrouter" || provider === "openai-compatible") {
        const projectReference = option(args, "--project");
        const baseUrl = option(args, "--base-url");
        const label = option(args, "--label");
        const apiKeyStdin = flag(args, "--api-key-stdin");
        if (provider === "openai-compatible" && !baseUrl) {
          throw new Error("--base-url is required for openai-compatible");
        }
        if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
        const apiKey = apiKeyStdin
          ? await readStdinValue(true)
          : await readTemplateSecretValue();
        const connection = await client.connectModelAccessApiKey({
          provider:
            provider === "openrouter" ? "openrouter" : "openai_compatible",
          api_key: apiKey,
          ...(baseUrl ? { base_url: baseUrl } : {}),
          ...(label ? { label } : {}),
        });
        if (globals.json) printJSON(connection);
        else {
          process.stdout.write(
            `Connected ${connection.label}; status ${connection.status}.\n`,
          );
          if (projectReference) {
            process.stdout.write(
              `Next: opencomputer model-route set --project ${projectReference} --connection ${connection.id} --model <model>\n`,
            );
          }
        }
        return;
      }
      const projectReference = option(args, "--project");
      const legacyEnvironment = option(args, "--environment");
      if (legacyEnvironment && !projectReference)
        throw new Error("--environment requires --project <id|slug>");
      if (
        legacyEnvironment &&
        !["development", "production", "both"].includes(legacyEnvironment)
      )
        throw new Error(
          "--environment must be development, production, or both",
        );
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const currentAgentRoot = projectReference ? null : await findAgentRoot();
      const project = shouldBindModelAccessProject(
        projectReference,
        currentAgentRoot,
      )
        ? await selectedProject(client, config, projectReference)
        : undefined;
      const environments = project
        ? projectEnvironments(project.environmentMode)
        : [];
      const receipt = await client.connectModelAccess({ provider: "openai" });
      process.stdout.write(
        "Opening a local callback and your browser to authorize your Codex account…\n",
      );
      const { credential, accountHint } = await codexLogin();
      const connection = await client.relayModelAccess(receipt.connection.id, {
        access_token: credential.access_token,
        refresh_token: credential.refresh_token,
        token_type: credential.token_type,
        expires_at: credential.expires_at,
      });
      const bindings = project
        ? await Promise.all(
            environments.map((environment) =>
              client.putModelAccessBinding({
                projectId: project.projectId,
                provider: "openai",
                environment,
                enabled: true,
              }),
            ),
          )
        : [];
      if (globals.json)
        printJSON({
          ...connection,
          external_account_hint: accountHint,
          bindings,
        });
      else {
        process.stdout.write(
          `Connected Codex account as ${connection.label}; status ${connection.status}.\n`,
        );
        if (project) {
          process.stdout.write(
            `Enabled Codex for ${project.projectId}${
              project.environmentMode === "legacy"
                ? " (development and production)"
                : ""
            }.\n`,
          );
        }
      }
      return;
    }
    if (action === "list" || action === "ls" || action === undefined) {
      const connections = await client.modelAccessConnections();
      if (globals.json) printJSON(connections);
      else if (!connections.length)
        process.stdout.write("No model access connections.\n");
      else {
        for (const connection of connections) {
          process.stdout.write(
            `${connection.provider.padEnd(10)} ${connection.status.padEnd(18)} ` +
              `${connection.label}${connection.externalAccountHint ? ` (${connection.externalAccountHint})` : ""}\n`,
          );
        }
      }
      return;
    }
    if (action === "disconnect") {
      const provider = consumeModelAccessProvider(args);
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const connections = await client.modelAccessConnections();
      const apiProvider =
        provider === "claude"
          ? "anthropic"
          : provider === "openrouter"
            ? "openrouter"
            : provider === "openai-compatible"
              ? "openai_compatible"
              : "openai";
      const connection = connections.find((c) => c.provider === apiProvider);
      if (!connection) throw new Error(`No ${provider} connection found.`);
      const updated = await client.disconnectModelAccess(connection.id);
      if (globals.json) printJSON(updated);
      else process.stdout.write(`Disconnected ${connection.label}.\n`);
      return;
    }
    throw new Error(
      "Use `opencomputer model-access connect|list|disconnect` with codex, openrouter, or openai-compatible.",
    );
  }

  if (command === "model-route") {
    const action = args.shift();
    const projectReference = option(args, "--project");
    const project = await selectedProject(client, config, projectReference);
    if (action === "list" || action === "ls" || action === undefined) {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const routes = await client.modelRoutes(project.projectId);
      if (globals.json) printJSON(routes);
      else if (!routes.length) process.stdout.write("No model routes.\n");
      else
        for (const route of routes) {
          process.stdout.write(
            `${route.environment.padEnd(11)} ${(route.agentId ?? "project").padEnd(20)} ${route.model} via ${route.connectionId} (${route.fallback}) r${route.revision}\n`,
          );
        }
      return;
    }
    const agentId = option(args, "--agent");
    if (action === "set") {
      const connectionId = option(args, "--connection");
      const model = option(args, "--model");
      const fallback = option(args, "--fallback") ?? "fail";
      if (!connectionId || !model)
        throw new Error("--connection and --model are required");
      if (fallback !== "fail" && fallback !== "managed") {
        throw new Error("--fallback must be fail or managed");
      }
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const routes = await Promise.all(
        projectEnvironments(project.environmentMode).map((environment) =>
          client.putModelRoute({
            projectId: project.projectId,
            environment,
            connectionId,
            model,
            ...(agentId ? { agentId } : {}),
            fallback,
          }),
        ),
      );
      if (globals.json) printJSON(routes);
      else
        process.stdout.write(
          `Set ${agentId ? `agent ${agentId}` : "project"} route${
            project.environmentMode === "legacy"
              ? " for development and production"
              : ""
          }.\n`,
        );
      return;
    }
    if (action === "delete" || action === "remove") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      await Promise.all(
        projectEnvironments(project.environmentMode).map((environment) =>
          client.deleteModelRoute({
            projectId: project.projectId,
            environment,
            ...(agentId ? { agentId } : {}),
          }),
        ),
      );
      if (globals.json) printJSON({ deleted: true });
      else
        process.stdout.write(
          `Removed model route${
            project.environmentMode === "legacy"
              ? " from development and production"
              : ""
          }.\n`,
        );
      return;
    }
    throw new Error("Use `opencomputer model-route set|list|delete`.");
  }

  if (command === "env") {
    const action = args.shift();
    const projectReference = option(args, "--project");
    const agentOption = option(args, "--agent");
    const environmentValue = option(args, "--environment");
    const project = await selectedProject(client, config, projectReference);
    const environment = environmentOption(
      environmentValue,
      project.environmentMode,
    );
    const agentId = agentOption
      ? agentOption === "current"
        ? project.agentId
        : agentOption
      : undefined;
    if (action === "list") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const variables = await client.runtimeVariables({
        projectId: project.projectId,
        environment,
        ...(agentId ? { agentId } : {}),
      });
      if (globals.json) printJSON(variables);
      else if (!variables.length)
        process.stdout.write("No runtime variables.\n");
      else {
        for (const variable of variables) {
          process.stdout.write(
            `${variable.name.padEnd(28)} ${variable.environment.padEnd(12)} ` +
              `${variable.agentId ?? "project"}\n`,
          );
        }
      }
      return;
    }
    const name = args.shift()?.trim().toUpperCase();
    if (!name) {
      throw new Error("Use `opencomputer env set|list|remove <name>`.");
    }
    if (action === "set") {
      const valueStdin = flag(args, "--value-stdin");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const variable = await client.putRuntimeVariable({
        projectId: project.projectId,
        name,
        value: await readStdinValue(valueStdin),
        environment,
        ...(agentId ? { agentId } : {}),
      });
      if (globals.json) printJSON(variable);
      else {
        process.stdout.write(
          `Set ${variable.name} for ${variable.agentId ?? "project"} ` +
            `(${variable.environment}). Restart the agent runtime to apply it.\n`,
        );
      }
      return;
    }
    if (action === "remove" || action === "delete") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      await client.deleteRuntimeVariable({
        projectId: project.projectId,
        name,
        environment,
        ...(agentId ? { agentId } : {}),
      });
      if (globals.json)
        printJSON({ removed: true, name, environment, agentId });
      else process.stdout.write(`Removed runtime variable ${name}.\n`);
      return;
    }
    throw new Error("Use `opencomputer env set|list|remove <name>`.");
  }

  if (command === "webhooks") {
    const action = args.shift();
    const projectReference = option(args, "--project");
    const agentOption = option(args, "--agent");
    const environmentValue = option(args, "--environment");
    const project = await selectedProject(client, config, projectReference);
    const environment = environmentOption(
      environmentValue,
      project.environmentMode,
    );
    const agentId = await selectedSessionAgent(
      client,
      project,
      !agentOption || agentOption === "current" ? undefined : agentOption,
    );
    if (action === "list") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const webhooks = await client.webhooks({
        projectId: project.projectId,
        environment,
        agentId,
      });
      if (globals.json) printJSON(webhooks);
      else if (!webhooks.length) process.stdout.write("No webhooks.\n");
      else {
        for (const webhook of webhooks) {
          process.stdout.write(
            `${webhook.id}  ${webhook.enabled ? "enabled " : "disabled"}  ` +
              `${webhook.name}  ${webhook.invocationUrl}` +
              (webhook.identity ? `  identity=${webhook.identity}` : "") +
              "\n",
          );
        }
      }
      return;
    }
    if (action === "create") {
      const name = args.shift()?.trim();
      const identity = option(args, "--identity");
      if (!name || args.length) {
        throw new Error(
          "Use `opencomputer webhooks create <name> [--identity header:<name>|body:<json-pointer>]`.",
        );
      }
      const existing = (
        await client.webhooks({
          projectId: project.projectId,
          environment,
          agentId,
        })
      ).find((candidate) => candidate.name === name);
      const webhook =
        existing ??
        (await client.createWebhook({
          projectId: project.projectId,
          name,
          environment,
          agentId,
          ...(identity ? { identity } : {}),
        }));
      if (globals.json) printJSON({ ...webhook, reused: Boolean(existing) });
      else {
        process.stdout.write(
          `${existing ? "Reused" : "Created"} ${webhook.name} (${webhook.id}) for ${agentId}@${environment}.\n` +
            `URL: ${webhook.invocationUrl}\n` +
            (webhook.identity ? `Identity: ${webhook.identity}\n` : "") +
            (existing
              ? "The existing token remains unchanged; this URL omits it.\n"
              : `Token: ${webhook.token ?? "unavailable"}\n` +
                "Save this URL now. It carries the token and will not be shown again.\n"),
        );
      }
      return;
    }
    const webhookId = args.shift();
    const identityOption =
      action === "update" ? option(args, "--identity") : undefined;
    if (!webhookId || args.length) {
      throw new Error(
        "Use `opencomputer webhooks list|create|update|enable|disable|rotate-token|remove`.",
      );
    }
    if (action === "update") {
      if (identityOption === undefined) {
        throw new Error(
          "Use `opencomputer webhooks update <id> --identity header:<name>|body:<json-pointer>|none`.",
        );
      }
      const webhook = await client.updateWebhook({
        projectId: project.projectId,
        webhookId,
        identity: identityOption === "none" ? null : identityOption,
      });
      if (globals.json) printJSON(webhook);
      else
        process.stdout.write(
          webhook.identity
            ? `${webhook.name} now takes its delivery identity from ${webhook.identity}.\n`
            : `${webhook.name} now treats every delivery without an Idempotency-Key as new.\n`,
        );
      return;
    }
    if (action === "enable" || action === "disable") {
      const webhook = await client.updateWebhook({
        projectId: project.projectId,
        webhookId,
        enabled: action === "enable",
      });
      if (globals.json) printJSON(webhook);
      else
        process.stdout.write(
          `${action === "enable" ? "Enabled" : "Disabled"} ${webhook.name}.\n`,
        );
      return;
    }
    if (action === "rotate-token") {
      const webhook = await client.rotateWebhookToken({
        projectId: project.projectId,
        webhookId,
      });
      if (globals.json) printJSON(webhook);
      else {
        process.stdout.write(
          `Rotated the token for ${webhook.name}.\n` +
            `URL: ${webhook.invocationUrl}\n` +
            `Token: ${webhook.token ?? "unavailable"}\n` +
            "Save this URL now. The previous token and URL no longer work.\n",
        );
      }
      return;
    }
    if (action === "remove" || action === "delete") {
      await client.deleteWebhook({ projectId: project.projectId, webhookId });
      if (globals.json) printJSON({ deleted: true, webhookId });
      else process.stdout.write(`Removed webhook ${webhookId}.\n`);
      return;
    }
    throw new Error(
      "Use `opencomputer webhooks list|create|update|enable|disable|rotate-token|remove`.",
    );
  }

  if (command === "database") {
    const action = args.shift();
    const projectReference = option(args, "--project");
    const environmentValue = option(args, "--environment");
    const parameters = options(args, "--parameter").map(databaseParameter);
    const sql = args.shift();
    if (action !== "query" || !sql || args.length) {
      throw new Error(
        "Use `opencomputer database query <sql> [--environment development|production] [--parameter <json>]... [--project <id|slug>]`.",
      );
    }
    const project = await selectedProject(client, config, projectReference);
    const environment = environmentOption(
      environmentValue,
      project.environmentMode,
    );
    const result = await client.databaseQuery({
      projectId: project.projectId,
      environment,
      sql,
      parameters,
    });
    if (globals.json) printJSON(result);
    else printDatabaseResult(result);
    return;
  }

  if (command === "memory") {
    const action = args.shift();
    const projectReference = option(args, "--project");
    const environmentValue = option(args, "--environment");
    if (!action) throw new Error(MEMORY_USAGE);
    const project = await selectedProject(client, config, projectReference);
    const environment = environmentOption(
      environmentValue,
      project.environmentMode,
    );
    const projectId = project.projectId;

    if (action === "export") {
      const out = option(args, "--out");
      const explicitResources = options(args, "--resource");
      if (!out || args.length) {
        throw new Error(
          "Use `opencomputer memory export --out <dir> [--resource <id>] [--environment development|production]`.",
        );
      }
      const listing = explicitResources.length
        ? undefined
        : await memoryResources(client, projectId, environment);
      const resources = listing
        ? listing.resources.map((resource) => resource.id)
        : [...new Set(explicitResources)];
      if (!resources.length) {
        throw new CLIError(
          "memory_resources_unknown",
          `No ${environment} memory resources exist for this project.`,
          "Pass --resource <id> for each resource to export, or deploy an agent that declares memory.",
        );
      }
      const exported: Array<{ resource: string; id: string; path: string }> =
        [];
      for (const resource of resources) {
        const directory = resolvePath(out, resource);
        await mkdir(directory, { recursive: true });
        let cursor: string | undefined;
        do {
          const page = await client.memoryDocuments({
            projectId,
            resource,
            environment,
            ...(cursor ? { cursor } : {}),
          });
          for (const meta of page.documents) {
            const { document } = await client.memoryDocument({
              projectId,
              resource,
              id: meta.id,
              environment,
            });
            const path = join(directory, `${document.id}.json`);
            await writeFile(
              path,
              `${JSON.stringify(document, null, 2)}\n`,
              "utf8",
            );
            exported.push({ resource, id: document.id, path });
          }
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
      }
      const undeclared =
        listing?.resources
          .filter((resource) => !resource.declared)
          .map((resource) => resource.id) ?? [];
      if (globals.json) {
        printJSON({
          environment,
          exported,
          ...(listing ? { resources: listing.resources } : {}),
        });
      } else {
        for (const entry of exported) process.stdout.write(`${entry.path}\n`);
        process.stdout.write(
          `Exported ${exported.length} document${exported.length === 1 ? "" : "s"} ` +
            `from ${resources.length} resource${resources.length === 1 ? "" : "s"} (${environment}).\n` +
            (undeclared.length
              ? `Not declared by any active deployment: ${undeclared.join(", ")}.\n`
              : ""),
        );
      }
      return;
    }

    const resource = args.shift();
    if (action === "list" && !resource) {
      const listing = await memoryResources(client, projectId, environment);
      if (globals.json) printJSON(listing);
      else {
        printMemoryResources(listing.resources, environment);
        if (listing.source === "declarations") {
          process.stdout.write(
            "Listed from active deployments' declarations; this backend has no resource inventory, so undeclared resources and document counts are not shown.\n",
          );
        }
      }
      return;
    }
    if (!resource) throw new Error(MEMORY_USAGE);
    if (action === "list") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const documents: MemoryDocumentMeta[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.memoryDocuments({
          projectId,
          resource,
          environment,
          ...(cursor ? { cursor } : {}),
        });
        documents.push(...page.documents);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      if (globals.json) printJSON({ documents });
      else if (!documents.length) {
        process.stdout.write(`No ${environment} documents in ${resource}.\n`);
      } else {
        for (const document of documents) {
          process.stdout.write(
            `${document.id.padEnd(24)} ${document.title.padEnd(32)} ` +
              `${memorySizeLabel(document).padEnd(24)} ` +
              `${document.agentWrites.padEnd(9)} ${document.updatedAt} ` +
              `${memoryWriterLabel(document)}\n`,
          );
        }
      }
      return;
    }

    const id = args.shift();
    if (!id) throw new Error(MEMORY_USAGE);
    const target = { projectId, resource, id, environment };

    if (action === "show") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const { document } = await client.memoryDocument(target);
      if (globals.json) printJSON(document);
      else printMemoryDocument(document);
      return;
    }
    if (action === "create") {
      const title = option(args, "--title");
      const summary = option(args, "--summary");
      const frozen = flag(args, "--frozen");
      const text = await readMemoryText(args);
      if (!title || args.length) {
        throw new Error(
          "Use `opencomputer memory create <resource> <id> --title <title> [--summary <text>] [--text-file <path>|--text-stdin] [--frozen]`.",
        );
      }
      const { document } = await client.createMemoryDocument({
        ...target,
        title,
        text: text ?? "",
        ...(summary !== undefined ? { summary } : {}),
        ...(frozen ? { agentWrites: "disabled" as const } : {}),
      });
      if (globals.json) printJSON(document);
      else {
        process.stdout.write(
          `Created ${resource}/${document.id} (${memorySizeLabel(document)}, ${environment}).\n`,
        );
      }
      return;
    }
    if (action === "edit") {
      const summary = option(args, "--summary");
      const supplied = await readMemoryText(args);
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const current = await client.memoryDocument(target);
      let edited:
        Awaited<ReturnType<typeof editMemoryTextInEditor>> | undefined;
      const text =
        supplied ??
        (edited = await editMemoryTextInEditor(
          resource,
          id,
          current.document.text,
        )).text;
      if (text === current.document.text && summary === undefined) {
        await edited?.discard();
        if (globals.json) printJSON(current.document);
        else process.stdout.write(`No changes to ${resource}/${id}.\n`);
        return;
      }
      const document = await saveMemoryEdit(client, {
        ...target,
        etag: current.etag,
        text,
        ...(summary !== undefined ? { summary } : {}),
        ...(edited
          ? { draft: { path: edited.path, discard: edited.discard } }
          : {}),
      });
      if (globals.json) printJSON(document);
      else {
        process.stdout.write(
          `Saved ${resource}/${document.id} (${memorySizeLabel(document)}, revision ${document.revision}).\n`,
        );
      }
      return;
    }
    if (action === "freeze" || action === "unfreeze") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const current = await client.memoryDocument(target);
      const agentWrites = action === "freeze" ? "disabled" : "enabled";
      const { document } =
        current.document.agentWrites === agentWrites
          ? current
          : await client.patchMemoryDocument({
              ...target,
              etag: current.etag,
              agentWrites,
            });
      if (globals.json) printJSON(document);
      else {
        process.stdout.write(
          `Agent writes ${document.agentWrites} for ${resource}/${document.id} (${environment}).\n`,
        );
      }
      return;
    }
    if (action === "remove" || action === "delete") {
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const current = await client.memoryDocument(target);
      await client.deleteMemoryDocument({ ...target, etag: current.etag });
      if (globals.json) printJSON({ deleted: true, resource, id, environment });
      else
        process.stdout.write(`Removed ${resource}/${id} (${environment}).\n`);
      return;
    }
    throw new Error(MEMORY_USAGE);
  }

  if (command === "logs") {
    const follow = flag(args, "--follow");
    let agentId = option(args, "--agent");
    const sessionId = option(args, "--session");
    const environmentValue = option(args, "--environment");
    let environment: ProjectEnvironment | undefined = environmentValue
      ? legacyEnvironmentFilter(environmentValue)
      : undefined;
    const limitValue = option(args, "--limit");
    const limit = limitValue ? Number.parseInt(limitValue, 10) : 200;
    if (!Number.isFinite(limit) || limit < 1 || limit > 1_000) {
      throw new Error("--limit must be between 1 and 1000");
    }
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    let insideProject = true;
    try {
      await findOpenComputerProjectRoot(process.cwd());
    } catch {
      insideProject = false;
    }
    if (agentId) {
      // An explicit agent needs no local binding; its own project's mode
      // decides the environment filter. Sessions are validated by the server.
      const owner = (await client.projects()).find((candidate) =>
        candidate.agents.some((agent) => agent.id === agentId),
      );
      if (owner) {
        environment = resolveEnvironmentFilter(
          projectEnvironmentMode(owner),
          environmentValue,
        );
      }
    } else if (insideProject && !sessionId) {
      const project = await selectedProject(client, config);
      agentId = project.agentId;
      environment = resolveEnvironmentFilter(
        project.environmentMode,
        environmentValue,
      );
    }
    let cursor = "";
    let stopped = false;
    const stop = (): void => {
      stopped = true;
    };
    process.once("SIGINT", stop);
    try {
      do {
        const result = await client.logs({
          ...(agentId ? { agentId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(environment ? { environment } : {}),
          ...(cursor ? { after: cursor } : {}),
          limit,
        });
        result.logs.forEach((entry) => printLog(entry, globals.json));
        cursor = result.cursor || cursor;
        if (follow && !stopped) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      } while (follow && !stopped);
    } finally {
      process.off("SIGINT", stop);
    }
    return;
  }

  if (command === "channels") {
    const action = args.shift();
    if (action !== "status") {
      throw new Error("Use `opencomputer channels status`.");
    }
    const projectReference = option(args, "--project");
    const agentOption = option(args, "--agent");
    const environmentValue = option(args, "--environment");
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const project = await selectedProject(client, config, projectReference);
    const environment = environmentOption(
      environmentValue,
      project.environmentMode,
    );
    const agentId = await selectedSessionAgent(
      client,
      project,
      !agentOption || agentOption === "current" ? undefined : agentOption,
    );
    const channels = (await client.channels()).filter(
      (channel) => channel.agentId === agentId && channel.alias === environment,
    );
    if (globals.json)
      printJSON({ projectId: project.projectId, environment, channels });
    else if (!channels.length) process.stdout.write("No matching channels.\n");
    else {
      for (const channel of channels) {
        process.stdout.write(
          `${channel.id} ${channel.status} ${channel.channel} ${channel.agentId}@${channel.alias}\n` +
            `  last event: ${channel.lastEventAt ?? "—"}\n` +
            `  last delivery: ${channel.lastDelivery ? `${channel.lastDelivery.status} at ${channel.lastDelivery.at}` : "—"}\n` +
            `  last error: ${channel.lastError ? `${channel.lastError.category} at ${channel.lastError.at}` : "—"}\n`,
        );
      }
    }
    return;
  }

  if (command === "session" || command === "sessions") {
    if (args[0] === "tail") {
      args.shift();
      const sessionId = args.shift();
      const afterValue = option(args, "--after");
      const follow = !flag(args, "--no-follow");
      if (!sessionId) throw new Error("A session ID is required.");
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
      const after = afterValue ? Number.parseInt(afterValue, 10) : 0;
      if (!Number.isFinite(after) || after < 0) {
        throw new Error("--after must be a non-negative event cursor");
      }
      await tailSession(client, sessionId, after, follow, globals.json);
      return;
    }
    if (args[0] === "files") {
      args.shift();
      await runSessionFiles(client, args, globals.json);
      return;
    }
    const session = parseSessionCommand(args);
    const sessionArgs = session.args;
    if (session.action === "list") {
      const filters = parseSessionListOptions(sessionArgs);
      if (sessionArgs.length)
        throw new Error(`Unexpected argument: ${sessionArgs[0]}`);
      // One page of rows, newest created first, narrowed by the exact
      // filters. The page carries the cursor of the next one; `--cursor`
      // continues from it with the same filters.
      const page = await client.sessions({
        ...filters,
        ...(session.agent ? { agent: session.agent } : {}),
      });
      if (globals.json) printJSON(page);
      else if (!page.sessions.length) process.stdout.write("No sessions.\n");
      else {
        page.sessions.forEach(printSession);
        if (page.nextCursor) {
          process.stdout.write(`More: --cursor ${page.nextCursor}\n`);
        }
      }
      return;
    }
    if (session.action === "create") {
      const prompt = sessionArgs.join(" ").trim();
      const project = await selectedProject(client, config, undefined);
      const agentId = await selectedSessionAgent(
        client,
        project,
        session.agent,
      );
      const agent = developmentAgentReference(agentId, project.environmentMode);
      // Sessions from the CLI run on the working environment, so its memory is bound.
      const documents =
        session.createDocuments && session.memory
          ? await ensureMemoryDocuments(client, {
              projectId: project.projectId,
              environment: workingEnvironment(project.environmentMode),
              bindings: session.memory,
            })
          : [];
      if (prompt) {
        const result = await runAgent(
          client,
          agent,
          prompt,
          session.keep,
          globals.json,
          globals.verbose === true,
          globals.idempotencyKey,
          session.memory,
        );
        if (globals.json) {
          printJSON(
            documents.length
              ? { ...(result as Record<string, unknown>), documents }
              : result,
          );
        }
        return;
      }
      const created = await createSessionWithMemory(
        client,
        agent,
        session.memory,
      );
      const connected = await waitForEvent(
        client,
        created.session.id,
        0,
        (event) => event.type === "runtime.connected",
        () => undefined,
        90_000,
      );
      if (!session.keep) {
        await client.suspendSession(created.session.id).catch(() => undefined);
      }
      const result = {
        sessionId: created.session.id,
        created: created.created,
        agentId: created.deployment?.agentId ?? agent,
        deploymentId: created.deployment?.id,
        ...(session.memory ? { memory: session.memory } : {}),
        ...(documents.length ? { documents } : {}),
        status: session.keep ? "running" : "suspended",
        cursor: connected.cursor,
      };
      if (globals.json) printJSON(result);
      else {
        process.stdout.write(
          `Session:    ${result.sessionId}${created.created ? "" : " (existing)"}\n` +
            `Agent:      ${result.agentId}\n` +
            `Deployment: ${result.deploymentId ?? "—"}\n` +
            printMemoryBindings(session.memory, documents) +
            `Runtime:    ${result.status}\n`,
        );
      }
      return;
    }
    const sessionId = sessionArgs.shift();
    if (!sessionId) throw new Error("A session ID is required.");
    if (session.action === "inspect") {
      if (sessionArgs.length)
        throw new Error(`Unexpected argument: ${sessionArgs[0]}`);
      printJSON(await client.session(sessionId));
      return;
    }
    if (session.action === "attach") {
      if (sessionArgs.length)
        throw new Error(`Unexpected argument: ${sessionArgs[0]}`);
      await attachSession(client, sessionId, globals.json);
      return;
    }
    if (session.action === "send") {
      const prompt = sessionArgs.join(" ").trim();
      if (!prompt) throw new Error("A prompt is required.");
      const result = await sendAgentTurn(
        client,
        sessionId,
        prompt,
        session.keep,
        globals.json,
        globals.idempotencyKey,
      );
      if (globals.json) {
        printJSON({ sessionId, ...result, status: "completed" });
      }
      return;
    }
    if (session.action === "end") {
      if (sessionArgs.length)
        throw new Error(`Unexpected argument: ${sessionArgs[0]}`);
      await client.terminateSession(sessionId).catch(() => undefined);
      const ended = await client.endSession(sessionId);
      if (globals.json) printJSON(ended);
      else process.stdout.write(`Session ${sessionId} ended.\n`);
      return;
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

/**
 * `session files <ls|download|cp> <session-id> ...`. A bare
 * `session files <session-id>` lists, so the common case stays short.
 */
async function runSessionFiles(
  client: OpenComputerClient,
  args: string[],
  json: boolean,
) {
  const printDownload = (result: DownloadResult) => {
    process.stdout.write(
      `${result.path} -> ${result.destination} (${formatSize(result.size)}, sha256 ${result.sha256})\n`,
    );
  };
  const action =
    args[0] === "ls" ||
    args[0] === "list" ||
    args[0] === "download" ||
    args[0] === "cp"
      ? (args.shift() as "ls" | "list" | "download" | "cp")
      : "ls";
  if (action === "ls" || action === "list") {
    const sessionId = args.shift();
    if (!sessionId) throw new Error("A session ID is required.");
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const files = await listWorkspaceFiles(client, sessionId);
    if (json) printJSON({ sessionId, files });
    else if (!files.length) process.stdout.write("No workspace files.\n");
    else {
      for (const file of files) {
        process.stdout.write(
          `${(file.lastModified ?? "").padEnd(24)} ${formatSize(file.size).padStart(10)}  ${file.path}\n`,
        );
      }
    }
    return;
  }
  const all = flag(args, "--all");
  const sessionId = args.shift();
  if (!sessionId) throw new Error("A session ID is required.");
  if (all) {
    const root = args.shift() ?? sessionId;
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const results = await downloadWorkspace(
      client,
      sessionId,
      root,
      (result) => {
        if (!json) printDownload(result);
      },
    );
    if (json) printJSON({ sessionId, root, files: results });
    else if (!results.length) process.stdout.write("No workspace files.\n");
    return;
  }
  const remote = args.shift();
  if (!remote) {
    throw new Error("A workspace file path is required (or pass --all).");
  }
  const workspacePath = normalizeWorkspacePath(remote);
  const destination = await resolveSingleDestination(
    args.shift(),
    workspacePath,
  );
  if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
  const result = await downloadWorkspaceFile(
    client,
    sessionId,
    workspacePath,
    destination,
  );
  if (json) printJSON({ sessionId, ...result });
  else printDownload(result);
}
