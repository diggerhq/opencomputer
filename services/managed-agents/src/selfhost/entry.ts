// The self-hosted gateway (spike): the hosted edge Worker, mounted on the Computer path only, for
// one VM under Miniflare (selfhost/gateway). Hosted-only routes answer 404 here, and their
// bindings (billing, Modal, Azure, Workers AI, the Account and Session objects, previews, wire,
// platform) are not bound. The operator signs in with BLUE_API_KEY (auth.ts's self-hosted path),
// which serve.mjs sets from SETUP_TOKEN. api-edge, in front, serves the dashboard and reaches
// this Worker with its agent token; SelfhostSignIn gives it /setup's WorkOS app.

import { WorkerEntrypoint } from "cloudflare:workers";
import edge from "../edge/index.js";
import { memberId } from "../ids/session-ids.js";
import { API_SCOPES } from "../auth/scopes.js";
import type { Principal } from "../auth/principal.js";
import type { LiveCredentials as LiveCredentialsRpc } from "../actors/live/contract.js";
import { slackOf } from "../actors/addresses.js";
import { computerOf, movedName, moveOrganization } from "../http/computer-objects.js";
import { computerModelKeyChanged } from "../http/dashboard/routes.js";
import { routeSlackDashboard } from "../http/slack/webhooks.js";
import type { SelfhostAccountDurableObject } from "./account.js";
import { COMPUTER_SLACK_SCOPES, SLACK_CALLBACK_PATH, handleSetup, type SetupDeps } from "./setup.js";

export { ComputerDurableObject, OrgDurableObject, SessionLogDurableObject, SlackDurableObject, ThreadWriterDurableObject } from "../edge/index.js";
export { LiveDurableObject } from "../actors/live/durable-object.js";

export { SelfhostAccountDurableObject } from "./account.js";

interface SelfhostEnv {
  BLUE_API_KEY?: string;
  BLUE_ACCOUNT_ID: string;
  /** SETUP_TOKEN (serve.mjs): /setup's credential. */
  SELFHOST_SETUP_TOKEN?: string;
  /** "1": /setup stays open once complete. */
  SP_SETUP_OPEN?: string;
  /** "1": /setup also answers requests that are not loopback (through PUBLIC_URL). */
  SP_SETUP_REMOTE?: string;
  /** The host's dial URL and token, for /setup's install command. */
  SELFHOST_HOST_URL?: string;
  SELFHOST_HOST_TOKEN?: string;
  COMPUTER_PUBLIC_ORIGIN?: string;
  ACCOUNTS: DurableObjectNamespace<SelfhostAccountDurableObject>;
}

/** Slack's routes on the Computer path; they get the Slack app /setup stored as SLACK_COMPUTER_*. */
function slackPath(pathname: string): boolean {
  return pathname.startsWith("/v1/webhooks/computer/slack/") || pathname === "/v1/computer/slack" || pathname.startsWith("/v1/computer/slack/");
}

/** Paths the self-hosted gateway serves; every other answers 404. */
function computerPath(pathname: string): boolean {
  return (
    pathname === "/v1/computer" ||
    pathname.startsWith("/v1/computer/") ||
    pathname.startsWith("/v1/webhooks/computer/slack/") ||
    pathname === "/v1/internal/live/revoke"
  );
}

/**
 * Dashboard reads outside the Computer path, which the self-hosted account answers as empty or not
 * set up (account.ts) so the Connections page shows its normal empty states instead of a 404.
 */
export function dashboardRoute(method: string, pathname: string): boolean {
  return (
    (method === "GET" && (pathname === "/v1/github" || pathname === "/v1/connections" || pathname === "/v1/agents")) ||
    (method === "POST" && pathname === "/v1/github/connect")
  );
}

/** The operator's principal, as auth.ts builds it for a bearer equal to BLUE_API_KEY. */
async function operatorPrincipal(org: string): Promise<Principal> {
  const subject = await memberId("local");
  return {
    org,
    subject,
    kind: "member",
    via: "api",
    scopes: [...API_SCOPES],
    audiences: ["org", `member:${subject}`],
    admin: true,
    credential: { id: "local", expiresAt: null },
  };
}

/**
 * Live's credential check, which api-edge answers in the hosted deployment: here the operator's
 * key is the one credential, and it is never revoked.
 */
export class LiveCredentials extends WorkerEntrypoint<SelfhostEnv> implements LiveCredentialsRpc {
  async revoked(_ids: string[]): Promise<string[]> {
    return [];
  }
  async principal(token: string): Promise<Principal | null> {
    const key = this.env.BLUE_API_KEY;
    if (!key || token !== key) return null;
    return operatorPrincipal(this.env.BLUE_ACCOUNT_ID);
  }
}

/** The WorkOS app and owner's email /setup stored, for api-edge's sign-in (its SELFHOST_SETUP binding). */
export class SelfhostSignIn extends WorkerEntrypoint<SelfhostEnv> {
  async signIn(): Promise<{ clientId: string; apiKey: string; ownerEmail: string | null } | null> {
    return this.env.ACCOUNTS.getByName(this.env.BLUE_ACCOUNT_ID).signIn();
  }
}

/** The env with the Slack app /setup stored, as the hosted Worker reads it from its vars; unchanged until all three are set. */
async function withSlackApp(env: SelfhostEnv): Promise<SelfhostEnv> {
  const app = await env.ACCOUNTS.getByName(env.BLUE_ACCOUNT_ID).slackApp();
  if (!app) return env;
  return {
    ...env,
    SLACK_COMPUTER_CLIENT_ID: app.clientId,
    SLACK_COMPUTER_CLIENT_SECRET: app.clientSecret,
    SLACK_COMPUTER_SIGNING_SECRET: app.signingSecret,
    SLACK_COMPUTER_SCOPES: COMPUTER_SLACK_SCOPES,
  } as SelfhostEnv;
}

function setupDeps(env: SelfhostEnv): SetupDeps {
  const org = env.BLUE_ACCOUNT_ID;
  const account = env.ACCOUNTS.getByName(org);
  const edgeEnv = env as never;
  const origin = env.COMPUTER_PUBLIC_ORIGIN?.replace(/\/+$/, "") || null;
  return {
    setupToken: env.SELFHOST_SETUP_TOKEN,
    open: env.SP_SETUP_OPEN === "1",
    remote: env.SP_SETUP_REMOTE === "1",
    publicUrl: origin,
    org,
    store: { status: () => account.status(), write: (w) => account.write(w) },
    host: env.SELFHOST_HOST_URL && env.SELFHOST_HOST_TOKEN ? { url: env.SELFHOST_HOST_URL, token: env.SELFHOST_HOST_TOKEN } : null,
    async hostConnected() {
      try {
        return (await computerOf(edgeEnv, org).overview(org)).computer?.connected ?? false;
      } catch {
        return null;
      }
    },
    modelKeyChanged: () => computerModelKeyChanged(edgeEnv, org),
    async slackLinked() {
      const slack = (await slackOf(edgeEnv, org).forHost()).slack;
      return slack ? { installed: true, ...(slack.teamName ? { teamName: slack.teamName } : {}) } : { installed: false };
    },
    async slackInstall() {
      const request = new Request(`${origin ?? "http://localhost"}/v1/computer/slack/install`, { method: "POST" });
      const response = await routeSlackDashboard(request, (await withSlackApp(env)) as never, () => operatorPrincipal(org));
      const body = (await response?.json().catch(() => null)) as { url?: string; detail?: string; title?: string } | null;
      if (response?.ok && body?.url) return { url: body.url };
      return { error: body?.detail ?? body?.title ?? "The Slack install could not start." };
    },
  };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Where the Slack OAuth callback lands (`${COMPUTER_PUBLIC_ORIGIN}/computer?slack=…`): the hosted dashboard's page, which this gateway does not run. */
function slackOutcomePage(url: URL): Response {
  const ok = url.searchParams.get("slack") === "connected";
  const reason = url.searchParams.get("reason") ?? "unknown";
  const message = ok ? "Slack is connected. Mention the app in a channel, or DM it, to start." : `Slack was not connected (${escapeHtml(reason)}).`;
  const html = `<!doctype html><meta charset="utf-8"><title>OpenComputer</title><p>${message}</p><p><a href="/setup">Back to setup</a></p>`;
  return new Response(html, {
    status: ok ? 200 : 400,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'", "referrer-policy": "no-referrer" },
  });
}

/**
 * At the gateway's start (serve.mjs asks once, through `scheduled`): an install whose organization's
 * Computer is still under its old name is moved under the rule's, `machine:<organization>` (design 029),
 * with the hosted deployment's own move. The host is not connected yet, so a turn the Computer still
 * counts as running does not hold it. A later start empties the old copy, a week after the move.
 *
 * A move that fails once the old object froze leaves that one forwarding and the new one arriving, and
 * neither serves. So a failed move is taken back here, and the start goes on only once the old object is
 * seen in use again (`back`: served under the old name, the next start moves again; a start that finds
 * the new object arriving, from a start that died midway, goes the same way). When it cannot be taken
 * back either, this throws and the gateway does not start: an install that answers nothing must say so.
 *
 * The release after this one deletes the move. Its start keeps one check in this place: `machine:<org>`
 * that points back or is arriving is an install that never finished here, and it refuses to start and
 * names this release, instead of serving an organization it cannot reach.
 */
export async function moveAtStart(env: SelfhostEnv): Promise<"moved" | "nothing" | "back"> {
  const org = env.BLUE_ACCOUNT_ID;
  const computers = env as unknown as Parameters<typeof computerOf>[0];
  const status = (name: string) => computerOf(computers, name, true).moveStatus();
  // Made now if it never was, the rule's object asks the old one whether it is in use, and points back at it if so.
  const at = await status(movedName(org));
  if (at.movedTo !== org && at.arrivingFrom !== org) {
    // Moved at an earlier start: the old copy goes once its week is over, and is refused until then.
    await moveOrganization(computers, org, "empty").catch((error) => {
      if (!(error instanceof Error && error.message.startsWith("move: "))) throw error;
    });
    return "nothing";
  }
  try {
    await moveOrganization(computers, org, "move", true);
    return "moved";
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    const now = await status(movedName(org));
    // The go-live aborts the instance that was asked: a failure after it is no failure of the move.
    if (now.arrival && !now.movedTo && !now.arrivingFrom) return "moved";
    try {
      if (now.arrivingFrom) await moveOrganization(computers, org, "back");
      const [rule, old] = [await status(movedName(org)), await status(org)];
      if (rule.movedTo !== org || rule.arrivingFrom || old.movedTo) throw new Error(`machine:${org} ${JSON.stringify({ movedTo: rule.movedTo, arrivingFrom: rule.arrivingFrom })}, ${org} ${JSON.stringify({ movedTo: old.movedTo })}`);
    } catch (back) {
      throw new Error(`the move failed (${why}) and could not be taken back (${back instanceof Error ? back.message : String(back)}): the organization is served under neither name`);
    }
    console.error(JSON.stringify({ level: "error", event: "computer.move_at_start_taken_back", organization: org, message: why }));
    return "back";
  }
}

export default {
  async fetch(request: Request, env: SelfhostEnv, context: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return Response.json({ ok: true, mode: "miniflare" });
    if (url.pathname === "/setup" || url.pathname.startsWith("/setup/")) return handleSetup(request, setupDeps(env));
    if (url.pathname === "/computer" && request.method === "GET") return slackOutcomePage(url);
    // slackRedirectUri names the hosted dashboard's proxy path; here it is the Worker's own.
    if (url.pathname === SLACK_CALLBACK_PATH) {
      url.pathname = "/v1/computer/slack/callback";
      request = new Request(url, request);
    }
    // The Slack-native Connect link (connections.ts connectUrl) names the same proxy path.
    if (url.pathname === "/api/managed-agents/computer/connect") {
      url.pathname = "/v1/computer/connect";
      request = new Request(url, request);
    }
    if (!computerPath(url.pathname) && !dashboardRoute(request.method, url.pathname)) return Response.json({ error: "not_found" }, { status: 404 });
    return edge.fetch(request, (slackPath(url.pathname) ? await withSlackApp(env) : env) as never, context);
  },  async scheduled(_event: unknown, env: SelfhostEnv): Promise<void> {
    try {
      const outcome = await moveAtStart(env);
      if (outcome === "moved") console.log(JSON.stringify({ level: "info", event: "computer.moved_at_start", organization: env.BLUE_ACCOUNT_ID, to: movedName(env.BLUE_ACCOUNT_ID) }));
    } catch (error) {
      console.error(JSON.stringify({ level: "error", event: "computer.move_at_start_failed", organization: env.BLUE_ACCOUNT_ID, message: error instanceof Error ? error.message : String(error) }));
      throw error;
    }
  },
};
