// The organization's computer (serverless-agents-ws work 052). The dashboard
// calls `/api/dashboard/managed-agents/computer…`; the edge proxies those
// routes to the backend's `/v1/computer…` with its org assertion. They are
// dashboard-only in v1: the API-key mount `/api/managed-agents` refuses them.
//
// Response bodies are rebuilt field by field from the binding contract, so a
// contract body passes through unchanged while anything the backend adds
// beside it (where the machine runs, what size it is) never reaches a browser.

import type { RouteFamily } from "./route_family";

const COMPUTER_ROUTE = /^\/computer(?:\/|$)/;
const COMPUTER_AGENT_ROUTE = /^\/computer\/agent(?:\/|$)/;

// The backend's codes are stable; the messages are written here so no
// infrastructure detail (cloud, capacity pools, hosts) reaches the dashboard.
export const COMPUTER_ERROR_MESSAGES: Record<string, string> = {
  computer_not_configured:
    "Computers are not available for this organization yet.",
  computer_not_found: "This organization does not have a computer yet.",
  computer_unavailable:
    "Your computer is temporarily unavailable. Try again shortly.",
  computer_capacity_unavailable:
    "We could not set up your computer right now. Try again shortly.",
  computer_busy: "Your computer is changing state. Try again in a moment.",
  computer_slack_not_configured:
    "The OpenComputer Slack app is not available yet.",
  computer_slack_not_installed:
    "No Slack workspace is linked to this organization.",
  computer_slack_already_linked:
    "That Slack workspace is already linked to another organization.",
  // The organization's model API keys (Anthropic; OpenAI's copy is below).
  computer_org_key_format:
    "That's not an Anthropic API key. Anthropic keys start with sk-ant-.",
  computer_org_key_forbidden:
    "Only an organization admin can change the organization's API key.",
  // Choose your agent (work 081).
  computer_agent_token_format:
    "That's not a setup token. It starts with sk-ant-oat01-.",
  computer_agent_token_rejected:
    "That token didn't work. Run claude setup-token again and paste the new one.",
  computer_agent_plan_conflict: "Use a different name and token for each Claude plan. Refresh if the list changed.",
  computer_agent_rate_limited: "Too many tries. Wait a few minutes.",
  computer_agent_already_connected:
    "Someone else already connected a subscription for this organization.",
  computer_agent_connect_in_slack: "Connect from Slack: !claude connect",
  computer_agent_disabled: "Your workspace admin turned this off.",
  computer_agent_not_member:
    "You're not a member of this organization's Slack workspace.",
  // One-command connect (work 082).
  computer_agent_codex_auth:
    "That's not a ChatGPT login. Paste the auth.json that codex login wrote.",
  computer_connect_code_invalid:
    "That connect code is not valid. Get a new one from the dashboard.",
  computer_harness_unavailable:
    "That agent isn't available on this computer yet.",
  invalid_request: "That choice isn't valid.",
};

/**
 * Fallback copy for a computer route when the backend's code is unknown. A
 * 404 on an agent route is an older backend without work 081, not a missing
 * computer, so it reads as the feature being on its way.
 */
function computerFallbackMessage(status: number, suffix: string): string {
  if (status === 401 || status === 403) {
    return "You do not have access to this organization's computer.";
  }
  if (status === 404) {
    return COMPUTER_AGENT_ROUTE.test(suffix)
      ? "Connecting a subscription isn't available yet. Try again shortly."
      : "This organization does not have a computer yet.";
  }
  if (status === 409) {
    return "Your computer is changing state. Try again in a moment.";
  }
  if (status === 429) return "Too many requests. Try again shortly.";
  if (status >= 500) {
    return "Your computer is temporarily unavailable. Try again shortly.";
  }
  return "The computer request could not be completed.";
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function publicComputer(value: unknown): Record<string, unknown> | null {
  const computer = record(value);
  if (!computer) return null;
  return {
    state: computer.state,
    connected: computer.connected === true,
    vcpus: computer.vcpus,
    memoryGiB: computer.memoryGiB,
    diskGiB: computer.diskGiB,
    lastError: optionalString(computer.lastError),
    createdAt: computer.createdAt,
    updatedAt: computer.updatedAt,
  };
}

const AGENT_CHOICES = new Set(["claude", "codex", "credits"]);
const SUBSCRIPTION_PROVIDERS = new Set(["claude", "codex"]);
// A ChatGPT plan name from the token's claims ("plus", "pro", "team"...).
const SUBSCRIPTION_PLAN = /^[A-Za-z0-9_-]{1,32}$/;
const SUBSCRIPTION_HEALTH = new Set([
  "ok",
  "unchecked",
  "paused",
  "limited",
  "invalid",
]);

function publicSlackUser(value: unknown): Record<string, string> | null {
  const user = record(value);
  if (
    !user ||
    typeof user.id !== "string" ||
    typeof user.name !== "string" ||
    typeof user.teamName !== "string"
  ) {
    return null;
  }
  return { id: user.id, name: user.name, teamName: user.teamName };
}

// `undefined` when the value breaks the contract; `null` is a real "none".
function publicSubscription(
  value: unknown,
): Record<string, unknown> | null | undefined {
  if (value === null) return null;
  const subscription = record(value);
  if (
    !subscription ||
    typeof subscription.provider !== "string" ||
    !SUBSCRIPTION_PROVIDERS.has(subscription.provider) ||
    typeof subscription.health !== "string" ||
    !SUBSCRIPTION_HEALTH.has(subscription.health) ||
    typeof subscription.setAt !== "string"
  ) {
    return undefined;
  }
  return {
    provider: subscription.provider,
    health: subscription.health,
    ...(subscription.provider === "claude" && Array.isArray(subscription.plans)
      ? { plans: subscription.plans.flatMap((value) => {
          const plan = record(value);
          if (!plan || typeof plan.id !== "string" || !/^(initial|[a-f0-9-]{36})$/.test(plan.id) ||
              typeof plan.label !== "string" || plan.label.length > 48 ||
              typeof plan.health !== "string" || !SUBSCRIPTION_HEALTH.has(plan.health)) return [];
          return [{ id: plan.id, label: plan.label, health: plan.health, active: plan.active === true, ...publicReceipt(plan.receipt),
            ...(typeof plan.limitedUntil === "string" ? { limitedUntil: plan.limitedUntil } : {}) }];
        }) }
      : {}),
    ...(typeof subscription.limitedUntil === "string"
      ? { limitedUntil: subscription.limitedUntil }
      : {}),
    setAt: subscription.setAt,
    ...(subscription.provider === "codex" &&
    typeof subscription.plan === "string" &&
    SUBSCRIPTION_PLAN.test(subscription.plan)
      ? { plan: subscription.plan }
      : {}),
  };
}

/**
 * The person's agent block (work 081), rebuilt field by field. Null when the
 * backend sends none or one that breaks the contract: the dashboard then
 * skips the agent step rather than guessing.
 */
const HARNESS = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_HARNESSES = 16;

/** Known-safe harness names, once each, in blue's order. */
function publicHarnesses(values: unknown[]): string[] {
  const names = values.filter(
    (value): value is string =>
      typeof value === "string" && HARNESS.test(value),
  );
  return [...new Set(names)].slice(0, MAX_HARNESSES);
}

export function publicComputerAgent(
  value: unknown,
): Record<string, unknown> | null {
  const agent = record(value);
  if (!agent) return null;
  const choice = agent.choice ?? null;
  if (
    choice !== null &&
    !(typeof choice === "string" && AGENT_CHOICES.has(choice))
  ) {
    return null;
  }
  const subscription = publicSubscription(agent.subscription ?? null);
  if (subscription === undefined) return null;
  if (typeof agent.managedModel !== "string" || !agent.managedModel) {
    return null;
  }
  // Connections manages both plans even when the other harness is selected.
  const plans = record(agent.subscriptions);
  const claude = publicSubscription(plans?.claude);
  const codex = publicSubscription(plans?.codex);
  const linkedSlackUser = publicSlackUser(agent.linkedSlackUser);
  return {
    choice,
    linked: agent.linked === true,
    ...(linkedSlackUser ? { linkedSlackUser } : {}),
    subscription,
    ...(claude !== undefined && codex !== undefined ? { subscriptions: { claude, codex } } : {}),
    managedModel: agent.managedModel,
    // The harnesses this computer can run (work 082): the rollout gate and
    // kill switch. Absent from an older blue, so absent here too, and the
    // web keeps today's Claude-only cards.
    ...(Array.isArray(agent.harnesses)
      ? { harnesses: publicHarnesses(agent.harnesses) }
      : {}),
  };
}

function requiredAgent(value: unknown): Record<string, unknown> {
  const agent = publicComputerAgent(value);
  if (!agent) throw new Error("Invalid computer agent");
  return agent;
}

function publicComputerStatus(body: Record<string, unknown>) {
  const slack = record(body.slack) ?? {};
  const github = record(body.github) ?? {};
  const agent = publicComputerAgent(body.agent);
  return {
    computer: publicComputer(body.computer),
    slack: {
      installed: slack.installed === true,
      ...(typeof slack.teamId === "string" ? { teamId: slack.teamId } : {}),
      ...(typeof slack.teamName === "string"
        ? { teamName: slack.teamName }
        : {}),
      ...(typeof slack.botUserId === "string"
        ? { botUserId: slack.botUserId }
        : {}),
    },
    github: {
      connected: github.connected === true,
      installations: Array.isArray(github.installations)
        ? github.installations.map((value) => {
            const installation = record(value) ?? {};
            return {
              id:
                typeof installation.id === "number"
                  ? String(installation.id)
                  : installation.id,
              accountLogin: installation.accountLogin,
            };
          })
        : [],
    },
    plan: body.plan === "paid" ? "paid" : "free",
    ...(agent ? { agent } : {}),
  };
}

function httpsURL(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function publicComputerSession(value: unknown): Record<string, unknown> {
  const session = record(value) ?? {};
  return {
    key: session.key,
    title: session.title,
    channelId: session.channelId,
    threadTs: session.threadTs,
    ownerSlackUserId: optionalString(session.ownerSlackUserId),
    status: session.status,
    updatedAt: session.updatedAt,
    slackUrl: httpsURL(session.slackUrl),
  };
}

function publicComputerSessions(body: Record<string, unknown>) {
  return {
    sessions: Array.isArray(body.sessions)
      ? body.sessions.map(publicComputerSession)
      : [],
  };
}

function publicSlackInstall(body: Record<string, unknown>) {
  const url = httpsURL(body.url);
  if (!url) throw new Error("Invalid Slack install URL");
  return { url };
}

function publicAgentConnect(body: Record<string, unknown>) {
  const via = body.via;
  if (via !== "own" && via !== "pool" && via !== "none") {
    throw new Error("Invalid computer agent connect response");
  }
  return {
    agent: requiredAgent(body.agent),
    verified: body.verified === true,
    via,
  };
}

function publicAgentOnly(body: Record<string, unknown>) {
  return { agent: requiredAgent(body.agent) };
}

/** One organization model API key as anyone may see it: set or not, and its last four characters. */
function publicOrgModelKeyView(value: unknown) {
  const key = record(value);
  if (!key || typeof key.set !== "boolean") {
    throw new Error("Invalid computer model key response");
  }
  if (!key.set) return { set: false };
  if (
    typeof key.last4 !== "string" ||
    key.last4.length !== 4 ||
    typeof key.setAt !== "string"
  ) {
    throw new Error("Invalid computer model key response");
  }
  return { set: true, last4: key.last4, setAt: key.setAt };
}

function publicOrgModelKey(body: Record<string, unknown>) {
  return { key: publicOrgModelKeyView(body.key) };
}

/** Both of the organization's keys: Anthropic for Claude Code threads, OpenAI for Codex threads. */
function publicOrgModelKeys(body: Record<string, unknown>) {
  const keys = record(body.keys);
  if (!keys) throw new Error("Invalid computer model key response");
  return {
    keys: {
      anthropic: publicOrgModelKeyView(keys.anthropic),
      openai: publicOrgModelKeyView(keys.openai),
    },
  };
}

function publicReceipt(receipt: unknown) {
  return typeof receipt === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(receipt)
    ? { receipt } : {};
}

function publicConnectCode(body: Record<string, unknown>) {
  if (
    typeof body.code !== "string" ||
    !body.code ||
    typeof body.expiresAt !== "string"
  ) {
    throw new Error("Invalid computer connect code response");
  }
  return { code: body.code, expiresAt: body.expiresAt, ...publicReceipt(body.receipt) };
}

const CONNECTION_SERVICES = new Set(["linear", "gmail", "calendar", "drive", "sheets"]);
const GRANT_SCOPES = new Set(["session", "user"]);

/** A Connect link from a Slack thread (work 080): what the Connect page shows. */
function publicConnectionLink(body: Record<string, unknown>) {
  const service = body.service;
  if (typeof service !== "string" || !CONNECTION_SERVICES.has(service)) {
    throw new Error("Invalid computer connection link response");
  }
  const connections = Array.isArray(body.connections)
    ? body.connections.flatMap((value) => {
        const c = record(value);
        if (typeof c?.id !== "string" || typeof c.label !== "string") return [];
        return [{ id: c.id, label: c.label, displayName: optionalString(c.displayName) }];
      })
    : [];
  return {
    service,
    name: optionalString(body.name) ?? service,
    requestedBy: optionalString(body.requestedBy),
    threadUrl: httpsURL(body.threadUrl),
    scopes: Array.isArray(body.scopes) ? body.scopes.filter((s) => typeof s === "string" && GRANT_SCOPES.has(s)) : ["session"],
    connections,
  };
}

function publicConnectionGrant(body: Record<string, unknown>) {
  return { granted: body.granted === true };
}

/**
 * The contract's routes. `shape` rebuilds the success body from the
 * backend's; `null` means the route answers with no content (unlinking
 * Slack, disconnecting the agent), whatever the backend sent beside 204.
 */
interface ComputerRoute {
  method: string;
  suffix: string;
  shape: ((body: Record<string, unknown>) => unknown) | null;
}

const SERVICE_CONNECTIONS = "/computer/service-connections";
/** Said on that route only: elsewhere these codes are about something else. */
const SERVICE_CONNECTION_MESSAGES: Record<string, string> = {
  forbidden: "Only an organization admin can turn this on for everyone.",
  connection_not_found: "This account is no longer connected, or isn't yours.",
  connection_not_attachable: "This account can't be used here. Connect it again.",
  attachment_not_found: "It no longer worked there. Read the page again.",
};

/** One place an account at a built-in service works (work 218). */
function publicServiceAttachment(value: unknown) {
  const attachment = record(value);
  if (
    !attachment ||
    typeof attachment.service !== "string" ||
    typeof attachment.connectionId !== "string" ||
    typeof attachment.scope !== "string" ||
    typeof attachment.subject !== "string"
  ) {
    throw new Error("Invalid computer service connection response");
  }
  return {
    service: attachment.service,
    label: optionalString(attachment.label),
    connectionId: attachment.connectionId,
    scope: attachment.scope,
    subject: attachment.subject,
    createdAt: optionalString(attachment.createdAt),
  };
}

function publicServiceAttachments(body: Record<string, unknown>) {
  // Nothing said is not nothing granted: a person reads this to see what agents can reach.
  if (!Array.isArray(body.attachments)) {
    throw new Error("Invalid computer service connections response");
  }
  return { attachments: body.attachments.map(publicServiceAttachment) };
}

const COMPUTER_ROUTES: ReadonlyArray<ComputerRoute> = [
  { method: "GET", suffix: "/computer", shape: publicComputerStatus },
  { method: "POST", suffix: "/computer", shape: publicComputerStatus },
  {
    method: "GET",
    suffix: "/computer/sessions",
    shape: publicComputerSessions,
  },
  {
    method: "POST",
    suffix: "/computer/slack/install",
    shape: publicSlackInstall,
  },
  { method: "DELETE", suffix: "/computer/slack", shape: null },
  // Choose your agent (work 081).
  {
    method: "PUT",
    suffix: "/computer/agent/claude",
    shape: publicAgentConnect,
  },
  { method: "PUT", suffix: "/computer/agent/claude/plans", shape: publicAgentConnect },
  { method: "POST", suffix: "/computer/agent/claude/plans", shape: publicAgentOnly },
  { method: "DELETE", suffix: "/computer/agent/claude", shape: null },
  {
    method: "POST",
    suffix: "/computer/agent/claude/resume",
    shape: publicAgentOnly,
  },
  { method: "PUT", suffix: "/computer/agent/choice", shape: publicAgentOnly },
  // One-command connect (work 082): the dashboard mints a code the CLI redeems
  // on the public connect route; Codex's auth.json can also come in directly.
  {
    method: "POST",
    suffix: "/computer/agent/connect-code",
    shape: publicConnectCode,
  },
  { method: "PUT", suffix: "/computer/agent/codex", shape: publicAgentOnly },
  { method: "DELETE", suffix: "/computer/agent/codex", shape: null },
  // Work 080: the Connect page a Slack thread's Grant button opens.
  {
    method: "POST",
    suffix: "/computer/connection-link",
    shape: publicConnectionLink,
  },
  {
    method: "POST",
    suffix: "/computer/connection-link/grant",
    shape: publicConnectionGrant,
  },
  // Work 218: where each built-in account works, on the dashboard's Connections page.
  {
    method: "GET",
    suffix: SERVICE_CONNECTIONS,
    shape: publicServiceAttachments,
  },
  {
    method: "POST",
    suffix: SERVICE_CONNECTIONS,
    shape: publicServiceAttachment,
  },
  {
    method: "DELETE",
    suffix: SERVICE_CONNECTIONS,
    shape: null,
  },
];

function computerRoute(method: string, suffix: string) {
  return COMPUTER_ROUTES.find(
    (route) => route.method === method && route.suffix === suffix,
  );
}

/**
 * Codes whose backend message is written for people and names the agent
 * ("Codex isn't available on this computer yet."): it passes through when
 * it reads as one plain line (no control, format or other invisible
 * characters, no markup), else the fixed copy above stands in.
 */
const BACKEND_WORDED_CODES = new Set([
  "computer_harness_unavailable",
  // Why a Connect link cannot be used: expired, someone else's, the session ended.
  "computer_connection_link",
]);
const PERSON_READABLE = /^[^\p{C}<>]{1,200}$/u;

export const computerFamily: RouteFamily = {
  owns: (suffix) => COMPUTER_ROUTE.test(suffix),
  allows: (method, suffix) => computerRoute(method, suffix) !== undefined,
  // A dashboard surface in v1: API keys do not reach it.
  dashboardOnly: true,
  enabledFor: computerEnabledFor,
  async shapeSuccess(method, suffix, upstream) {
    const route = computerRoute(method, suffix);
    if (!route) throw new Error("Unsupported computer response");
    const headers = { "cache-control": "no-store" };
    if (!route.shape) return new Response(null, { status: 204, headers });
    const body = record(await upstream.json()) ?? {};
    return Response.json(route.shape(body), {
      status: upstream.status,
      headers,
    });
  },
  errorMessage: (code, status, suffix, backendMessage) =>
    suffix === SERVICE_CONNECTIONS && Object.hasOwn(SERVICE_CONNECTION_MESSAGES, code)
      ? SERVICE_CONNECTION_MESSAGES[code]
      : BACKEND_WORDED_CODES.has(code) && PERSON_READABLE.test(backendMessage)
      ? backendMessage
      : Object.hasOwn(COMPUTER_ERROR_MESSAGES, code)
        ? COMPUTER_ERROR_MESSAGES[code]
        : computerFallbackMessage(status, suffix),
};

// The organization's model API keys: members without a subscription of their
// own run on them, Claude Code threads on the Anthropic key and Codex threads
// on the OpenAI key. Every member reads them (last four only); an admin sets
// them, from the dashboard or with an API key (the CLI), so this family is not
// dashboard-only like the rest of the computer's routes. The backend refuses a
// member, a project key and the computer's own key.
const MODEL_KEY_ROUTE = /^\/computer\/model-key(?:\/(?:anthropic|openai))?$/;
const MODEL_KEY_ROUTES: ReadonlyArray<ComputerRoute> = [
  { method: "GET", suffix: "/computer/model-key", shape: publicOrgModelKeys },
  ...(["anthropic", "openai"] as const).flatMap((provider) => [
    {
      method: "PUT",
      suffix: `/computer/model-key/${provider}`,
      shape: publicOrgModelKey,
    },
    {
      method: "DELETE",
      suffix: `/computer/model-key/${provider}`,
      shape: null,
    },
  ]),
];

function modelKeyRoute(method: string, suffix: string) {
  return MODEL_KEY_ROUTES.find(
    (route) => route.method === method && route.suffix === suffix,
  );
}

const OPENAI_KEY_FORMAT =
  "That's not an OpenAI API key. OpenAI keys start with sk-. A ChatGPT login doesn't go here: connect it under Codex.";

export const computerModelKeyFamily: RouteFamily = {
  owns: (suffix) => MODEL_KEY_ROUTE.test(suffix),
  allows: (method, suffix) => modelKeyRoute(method, suffix) !== undefined,
  dashboardOnly: false,
  enabledFor: computerEnabledFor,
  async shapeSuccess(method, suffix, upstream) {
    const route = modelKeyRoute(method, suffix);
    if (!route) throw new Error("Unsupported computer response");
    const headers = { "cache-control": "no-store" };
    if (!route.shape) return new Response(null, { status: 204, headers });
    const body = record(await upstream.json()) ?? {};
    return Response.json(route.shape(body), {
      status: upstream.status,
      headers,
    });
  },
  errorMessage: (code, status, suffix) =>
    code === "computer_org_key_format" && suffix.endsWith("/openai")
      ? OPENAI_KEY_FORMAT
      : Object.hasOwn(COMPUTER_ERROR_MESSAGES, code)
        ? COMPUTER_ERROR_MESSAGES[code]
        : computerFallbackMessage(status, suffix),
};

/**
 * Whether an organization has its computer (work 052 rollout). Until
 * COMPUTER_ENABLED_FOR_ALL is "true", only organizations listed in
 * COMPUTER_ENABLED_ORGS (comma-separated ids) see it; for everyone else the
 * computer routes do not exist and the dashboard hides the page.
 */
export function computerEnabledFor(
  env: { COMPUTER_ENABLED_FOR_ALL?: string; COMPUTER_ENABLED_ORGS?: string },
  orgID: string | null | undefined,
): boolean {
  if (env.COMPUTER_ENABLED_FOR_ALL === "true") return true;
  if (!orgID) return false;
  return (env.COMPUTER_ENABLED_ORGS ?? "")
    .split(",")
    .map((id) => id.trim())
    .includes(orgID);
}

// The organization's model fallbacks (work 164): an ordered list per agent,
// each an API key or a subscription, the first healthy one serving members
// without a subscription of their own. Every member reads the lists (last four
// only); admins change them, from the dashboard or with an API key (the CLI),
// like the single key above. A subscription comes in by a connect code
// (`/connect-code`, redeemed by `model connect`) where the computer can mint
// one (`connect`), or as a pasted Claude setup token.
const MODEL_FALLBACKS_ROUTE =
  /^\/computer\/model-fallbacks(?:\/(?:anthropic|openai)(?:\/order|\/connect-code)?|\/fb_[0-9a-f]{16})?$/;
const FALLBACK_HEALTH = new Set(["serving", "standby", "limited", "invalid"]);

/** One fallback as anyone may see it: never its value, only the last four. */
function publicOrgFallback(value: unknown) {
  const fallback = record(value);
  if (
    !fallback ||
    typeof fallback.id !== "string" ||
    (fallback.kind !== "api_key" && fallback.kind !== "subscription") ||
    typeof fallback.label !== "string" ||
    typeof fallback.last4 !== "string" ||
    fallback.last4.length !== 4 ||
    typeof fallback.setAt !== "string" ||
    typeof fallback.health !== "string" ||
    !FALLBACK_HEALTH.has(fallback.health)
  ) {
    throw new Error("Invalid computer model fallback response");
  }
  return {
    id: fallback.id,
    kind: fallback.kind,
    label: fallback.label,
    last4: fallback.last4,
    ...(typeof fallback.addedBy === "string" ? { addedBy: fallback.addedBy } : {}),
    setAt: fallback.setAt,
    health: fallback.health,
    ...(typeof fallback.limitedUntil === "string" ? { limitedUntil: fallback.limitedUntil } : {}),
  };
}

function publicOrgFallbackList(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Invalid computer model fallback response");
  return value.map(publicOrgFallback);
}

function modelFallbacksShape(method: string, suffix: string) {
  const rest = suffix.slice("/computer/model-fallbacks".length);
  if (method === "GET" && rest === "") {
    return (body: Record<string, unknown>) => {
      const lists = record(body.fallbacks);
      if (!lists) throw new Error("Invalid computer model fallback response");
      return {
        fallbacks: {
          anthropic: publicOrgFallbackList(lists.anthropic),
          openai: publicOrgFallbackList(lists.openai),
        },
        canManage: body.canManage === true,
        connect: body.connect === true,
      };
    };
  }
  if (method === "POST" && /^\/(?:anthropic|openai)\/connect-code$/.test(rest)) return publicConnectCode;
  if (method === "POST" && /^\/(?:anthropic|openai)$/.test(rest)) {
    return (body: Record<string, unknown>) => ({ fallback: publicOrgFallback(body.fallback) });
  }
  if (method === "PUT" && /^\/(?:anthropic|openai)\/order$/.test(rest)) {
    return (body: Record<string, unknown>) => ({ fallbacks: publicOrgFallbackList(body.fallbacks) });
  }
  if (method === "PATCH" && /^\/fb_/.test(rest)) {
    return (body: Record<string, unknown>) => ({ fallback: publicOrgFallback(body.fallback) });
  }
  if (method === "DELETE" && /^\/fb_/.test(rest)) return null;
  return undefined;
}

export const computerModelFallbacksFamily: RouteFamily = {
  owns: (suffix) => MODEL_FALLBACKS_ROUTE.test(suffix),
  allows: (method, suffix) => modelFallbacksShape(method, suffix) !== undefined,
  dashboardOnly: false,
  enabledFor: computerEnabledFor,
  async shapeSuccess(method, suffix, upstream) {
    const shape = modelFallbacksShape(method, suffix);
    if (shape === undefined) throw new Error("Unsupported computer response");
    const headers = { "cache-control": "no-store" };
    if (!shape) return new Response(null, { status: 204, headers });
    const body = record(await upstream.json()) ?? {};
    return Response.json(shape(body), { status: upstream.status, headers });
  },
  // The backend's refusals here are written for people and differ by kind (a key or a subscription token).
  errorMessage: (code, status, suffix, backendMessage) =>
    code.startsWith("computer_org_") && PERSON_READABLE.test(backendMessage)
      ? backendMessage
      : Object.hasOwn(COMPUTER_ERROR_MESSAGES, code)
        ? COMPUTER_ERROR_MESSAGES[code]
        : computerFallbackMessage(status, suffix),
};
