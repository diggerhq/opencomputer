import {
  OpenComputerClient,
  type ComputerConnectRequest,
  type ComputerServiceAttachment,
} from "./api.js";
import { login, logout } from "./auth.js";
import {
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
  type ModelConnectArgs,
  connectSuccessMessage,
  isClaudeSetupToken,
  runClaudeSetupToken,
  sendComputerConnect,
  takeModelConnectArgs,
} from "./computer-connect.js";
import { resolveConfig } from "./config.js";
import { CLIError } from "./errors.js";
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
  idempotencyKey?: string;
}

export const SERVICE_CONNECTIONS = [
  "gmail",
  "calendar",
  "drive",
  "sheets",
  "linear",
] as const;

function printJSON(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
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

/**
 * `model connect claude|codex --code <code>`: obtain a fresh subscription
 * credential on this machine and hand it, with the dashboard's connect code,
 * to the organization's computer. Never reads ~/.codex/auth.json or Claude
 * Code's own login: a separate login keeps the person's own CLIs signed in.
 */
async function connectComputerSubscription(
  provider: ComputerConnectProvider,
  { code, tokenStdin, noBrowser }: ModelConnectArgs,
  client: OpenComputerClient,
  globals: GlobalOptions,
): Promise<void> {
  // Progress and the provider's own UI go to stderr under --json (stdout
  // carries only the JSON answer) or when stdout is not the terminal.
  const display =
    globals.json || !process.stdout.isTTY ? process.stderr : process.stdout;
  let body: ComputerConnectRequest;
  if (provider === "codex") {
    if (!noBrowser) {
      display.write(
        "Opening your browser to sign in to ChatGPT. Use the account that has your plan.\n",
      );
    }
    // The computer's Codex harness uses the token as codex_cli_rs.
    const { credential, idToken } = await codexLogin(
      "codex_cli_rs",
      noBrowser
        ? (url) => display.write(`Open this URL in a browser on this computer to sign in to ChatGPT:\n\n${url}\n\n`)
        : undefined,
    );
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
    await readHiddenValue(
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

async function readHiddenValue(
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

export async function runCommand(
  command: string,
  rawArgs: string[],
  globals: GlobalOptions,
): Promise<void> {
  const args = [...rawArgs];

  const config = await resolveConfig(globals);
  const client = new OpenComputerClient(config, globals.idempotencyKey);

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
      if (args.length) throw new Error(`Unexpected argument: ${args[0]}`);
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
      "Use `opencomputer connection connect|reconnect|list|status|grant|revoke|grants|fetch|remove`.",
    );
  }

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
        : await readHiddenValue(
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
        : await readHiddenValue(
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
    const usage = "Usage: opencomputer model connect claude|codex --code <code>";
    const action = args.shift();
    const provider = args.shift();
    if (action !== "connect" || (provider !== "claude" && provider !== "codex")) {
      throw new Error(usage);
    }
    // A connect code from the dashboard: connect the subscription to the
    // organization's computer (work 082). No OpenComputer login needed.
    const connect = takeModelConnectArgs(provider, args, {
      option: (name) => option(args, name),
      flag: (name) => flag(args, name),
    });
    await connectComputerSubscription(provider, connect, client, globals);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}
