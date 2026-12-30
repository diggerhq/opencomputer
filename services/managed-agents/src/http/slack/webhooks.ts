// The edge's Slack routes (tracks and threads, spec 40.11 step 1): Slack's events and
// interactions, the install and the unlink, all calling the Slack actor. The workspace →
// organization lookup is the team router, the Slack object named `slack-team:<teamId>`, with a
// cache in front of it (team-orgs.ts).

import { exchangeSlackOAuthCode } from "../../channels/slack-api.js";
import { verifySlackSignature } from "../../channels/slack-events.js";
import type { ComputerEdgeEnv } from "../../actors/computer/config.js";
import { publicOrigin, slackRedirectUri } from "../../actors/computer/config.js";
import { randomToken, sha256Hex } from "../../crypto/seal.js";
import type { Principal } from "../../auth/principal.js";
import { type ManagedAgentAuthEnv, signedInMember } from "../../edge/auth.js";
import { openAddress, openInstallLink } from "../../slack-api/bot-address.js";
import { orgOf, slackOf, type ActorEnv } from "../../actors/addresses.js";
import type { EdgeStamps } from "../../actors/slack/contract.js";
import { besideHosts } from "../../deployment-region.js";
import { appRequest } from "./app-requests.js";
import { APP_GONE, type Delivery, slackDelivery, TOO_MANY, TOO_MANY_WAITING, UNKNOWN_ADDRESS, UNSIGNED, UNVERIFIED } from "./delivery.js";
import { coloTeamOrgs, TEAM_ORG_TTL_MS, TeamOrgCache, type TeamLookup } from "./team-orgs.js";
import { decodeInstallState, encodeInstallState, parseInteraction, parseSlackEnvelope, slackAuthorizeUrl, slackTeamLinkName } from "../../slack-api/web-api.js";

export type SlackRouteEnv = ComputerEdgeEnv & ActorEnv;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const problem = (status: number, code: string, message: string) => json({ error: { code, message } }, status);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const teamRouter = (env: SlackRouteEnv, teamId: string) => slackOf(env, `slack-team:${teamId}`);

/**
 * The organization a workspace is linked to, as the routers say. An organization the Slack actor
 * has not imported yet is claimed only in Computer's old router; its actor imports on first touch
 * and then claims the team in the Slack router.
 */
async function routerOrg(env: SlackRouteEnv, teamId: string): Promise<string | null> {
  const org = await teamRouter(env, teamId).teamOrg();
  if (org) return org;
  const old = besideHosts(env.COMPUTERS, slackTeamLinkName(teamId), env) as unknown as { teamAccount(): Promise<string | null> };
  return old.teamAccount();
}

/** Workspace → organization: the isolate's memory, then the colo's cache, then the routers. */
const teamOrgs = new TeamOrgCache(TEAM_ORG_TTL_MS, Date.now, () =>
  typeof caches !== "undefined" && (caches as { default?: Cache }).default ? coloTeamOrgs((caches as unknown as { default: Cache }).default) : null,
);

/** The organization a workspace is linked to (null: none), through the cache. */
async function teamOrg(env: SlackRouteEnv, teamId: string): Promise<string | null> {
  return (await teamLookup(env, teamId)).org;
}

/** The same, with the layer that answered. */
function teamLookup(env: SlackRouteEnv, teamId: string): Promise<TeamLookup> {
  return teamOrgs.get(teamId, () => routerOrg(env, teamId));
}

/** Frees a workspace in the router, then forgets it in this isolate and colo. */
async function releaseTeam(env: SlackRouteEnv, teamId: string, org: string): Promise<void> {
  await teamRouter(env, teamId).releaseTeam(org);
  await teamOrgs.forget(teamId);
}

function configured(env: SlackRouteEnv): boolean {
  return Boolean(env.SLACK_COMPUTER_CLIENT_ID && env.SLACK_COMPUTER_CLIENT_SECRET && env.SLACK_COMPUTER_SIGNING_SECRET && env.SLACK_COMPUTER_SCOPES);
}

/** The address a published bot's own app was made with (slack-api/bot-address.ts). */
const BOT_APP_PATH = /^\/v1\/webhooks\/computer\/slack\/apps\/([\w.-]+)\/(events|interactivity)$/;

/** Slack's webhooks and the OAuth callback (their own authentication); null when the path is not one of them. */
export async function routeSlackPublic(request: Request, env: SlackRouteEnv, context: ExecutionContext): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === "/v1/webhooks/computer/slack/events" && request.method === "POST") return events(request, env, context);
  if (url.pathname === "/v1/webhooks/computer/slack/interactivity" && request.method === "POST") return interactions(request, env, context);
  const bots = BOT_APP_PATH.exec(url.pathname);
  if (bots && request.method === "POST") return botAppDelivery(request, env, context, bots[1]!, bots[2] === "events" ? "events" : "interactions");
  if (url.pathname === "/v1/computer/slack/callback" && request.method === "GET") return callback(env, url);
  if (url.pathname === "/v1/computer/slack/apps/callback" && request.method === "GET") return botAppCallback(request, env as SlackRouteEnv & ManagedAgentAuthEnv, url);
  return null;
}

/** The dashboard's install and unlink, as the caller's principal; null when the path is not one of them. */
export async function routeSlackDashboard(request: Request, env: SlackRouteEnv, principalOf: () => Promise<Principal | null>): Promise<Response | null> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  if (route !== "POST /v1/computer/slack/install" && route !== "DELETE /v1/computer/slack") return null;
  const principal = await principalOf();
  if (!principal || principal.kind === "agent") return problem(403, "forbidden", "The computer is managed from the dashboard");
  if (!configured(env)) return problem(503, "computer_slack_not_configured", "The Slack app is not available yet");
  const slack = slackOf(env, principal.org);
  if (route === "POST /v1/computer/slack/install") {
    const nonce = randomToken();
    await slack.startInstall(principal, nonce);
    return json({
      url: slackAuthorizeUrl({
        clientId: env.SLACK_COMPUTER_CLIENT_ID!,
        scopes: env.SLACK_COMPUTER_SCOPES!,
        redirectUri: slackRedirectUri(env),
        state: encodeInstallState(principal.org, nonce),
      }),
    });
  }
  const teamId = (await slack.forHost()).slack?.teamId;
  if (!teamId) return problem(404, "computer_slack_not_installed", "No Slack workspace is linked");
  await slack.unlink(principal);
  await releaseTeam(env, teamId, principal.org);
  return new Response(null, { status: 204 });
}

/** The verified raw body, or the Response that ends the request (and the delivery). */
async function verified(request: Request, env: SlackRouteEnv, delivery: Delivery): Promise<string | Response> {
  if (!env.SLACK_COMPUTER_SIGNING_SECRET) {
    delivery.end("unconfigured", { reason: "no_signing_secret" });
    return problem(503, "computer_slack_not_configured", "The Slack app is not available yet");
  }
  const raw = await request.text();
  if (!(await verifySlackSignature(raw, request.headers, env.SLACK_COMPUTER_SIGNING_SECRET))) {
    delivery.end("rejected", { reason: UNVERIFIED });
    return problem(401, "invalid_signature", "Invalid Slack signature");
  }
  return raw;
}

async function events(request: Request, env: SlackRouteEnv, context: ExecutionContext): Promise<Response> {
  const receivedAt = Date.now();
  const delivery = slackDelivery(env, request, "events", context);
  const raw = await verified(request, env, delivery);
  if (raw instanceof Response) return raw;
  let payload: { event_id?: unknown; team_id?: unknown };
  try {
    payload = JSON.parse(raw) as typeof payload;
  } catch {
    delivery.end("rejected", { reason: "invalid_json" });
    return problem(400, "invalid_json", "Invalid JSON");
  }
  const parsed = parseSlackEnvelope(payload);
  if (parsed.kind === "challenge") {
    delivery.end("ignored", { kind: "challenge" });
    return json({ challenge: parsed.challenge });
  }
  const teamId = typeof payload.team_id === "string" ? payload.team_id : undefined;
  const eventId = typeof payload.event_id === "string" ? payload.event_id : undefined;
  delivery.set({
    kind: parsed.kind === "message" && parsed.job.mentioned ? "mention" : parsed.kind,
    ...(parsed.kind === "message" && parsed.job.channelType === "im" ? { dm: true } : {}),
    ...(teamId ? { team: teamId } : {}),
    ...(eventId ? { eventId } : {}),
  });
  if (!teamId || (parsed.kind !== "revoked" && (!eventId || parsed.kind === "ignored"))) {
    delivery.end("ignored", { reason: !teamId ? "no_team" : !eventId ? "no_event_id" : "not_for_computer" });
    return json({ ok: true });
  }
  // Slack wants an answer within three seconds: the actor accepts after it.
  context.waitUntil(
    (async () => {
      const looked = await teamLookup(env, teamId);
      const org = looked.org;
      if (!org) {
        delivery.end("unlinked");
        return console.warn(JSON.stringify({ level: "warn", event: "slack.team_unlinked", teamId }));
      }
      delivery.set({ org });
      if (parsed.kind === "revoked") return void delivery.end("revoked", { reason: await releaseRevoked(env, teamId, org) });
      // The edge's times, for `ack.done`: what the wait before the actor has the message is made of.
      const e = { kind: "event" as const, id: eventId!, body: payload };
      let tries = 0;
      const accept = (to: string, edge: EdgeStamps) => retried(() => slackOf(env, to).accept({ ...e, edge }), () => delivery.set({ tries: ++tries }));
      if (!(await accept(org, { receivedAt, lookedUpAt: Date.now(), lookup: looked.cached ?? "router" })).unlinked) return void delivery.end("accepted");
      // A remembered link was stale (the workspace was released or relinked): forgotten, and the routers asked again.
      await teamOrgs.forget(teamId);
      const now = await teamOrg(env, teamId);
      if (!now || now === org) return void delivery.end("unlinked", { reason: "stale_link" });
      delivery.set({ org: now });
      // Its own lookup's time: the stale link's accept and the router's answer are no part of this one's way to the actor.
      if ((await accept(now, { receivedAt, lookedUpAt: Date.now(), lookup: "router" })).unlinked) return void delivery.end("unlinked", { reason: "relinked_unlinked" });
      delivery.end("accepted", { reason: "relinked" });
    })().catch((error) => {
      delivery.end("failed", {}, error);
      console.error(JSON.stringify({ level: "error", event: "slack.event_failed", message: errorText(error) }));
    }),
  );
  return json({ ok: true });
}

/** Tries before an `accept` that keeps failing is given up (and counted failed). */
export const ACCEPT_TRIES = 3;

/**
 * The call again, after a short wait, when Cloudflare marks its error retryable (a lost connection, a reset object;
 * not an overloaded one), at most ACCEPT_TRIES calls. Only for calls safe to repeat: the Slack actor's `accept` keeps
 * an event id and the work it owes in one transaction, so a second call for an id it took does nothing.
 */
export async function retried<T>(call: () => Promise<T>, tried: () => void, waitMs = 100): Promise<T> {
  for (let n = 1; ; n++) {
    tried();
    try {
      return await call();
    } catch (error) {
      const e = error as { retryable?: unknown; overloaded?: unknown } | null;
      if (n >= ACCEPT_TRIES || e?.retryable !== true || e.overloaded === true) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs * 4 ** (n - 1)));
    }
  }
}

async function interactions(request: Request, env: SlackRouteEnv, context: ExecutionContext): Promise<Response> {
  const delivery = slackDelivery(env, request, "interactions", context);
  const raw = await verified(request, env, delivery);
  if (raw instanceof Response) return raw;
  const interaction = parseInteraction(raw);
  if (!interaction) {
    delivery.end("rejected", { reason: "invalid_payload" });
    return problem(400, "invalid_payload", "Missing Slack interaction payload");
  }
  const teamId = interaction.team?.id;
  delivery.set({ ...(typeof interaction.type === "string" ? { kind: interaction.type } : {}), ...(teamId ? { team: teamId } : {}) });
  let org: string | null = null;
  try {
    org = teamId ? await teamOrg(env, teamId) : null;
  } catch (error) {
    delivery.end("failed", { reason: "team_lookup" }, error);
    throw error;
  }
  if (!org) {
    delivery.end(teamId ? "unlinked" : "ignored", teamId ? {} : { reason: "no_team" });
    return new Response(null, { status: 200 });
  }
  delivery.set({ org, tries: 1 });
  // Slack gives an interaction no id of its own: its trigger, else the hash of what was sent.
  const id = interaction.trigger_id ?? (await sha256Hex(raw));
  // A modal's answer goes back to Slack: errors keep it open, a view replaces it.
  try {
    const reply = await slackOf(env, org).interact(id, interaction);
    delivery.end("accepted", { reason: reply.errors ? "errors" : reply.view ? "view" : "done" });
    if (reply.errors) return json({ response_action: "errors", errors: reply.errors });
    if (reply.view) return json({ response_action: "update", view: reply.view });
  } catch (error) {
    delivery.end("failed", {}, error);
    console.error(JSON.stringify({ level: "error", event: "slack.interaction_failed", message: errorText(error) }));
  }
  return new Response(null, { status: 200 });
}

function redirect(env: SlackRouteEnv, outcome: { ok: true } | { ok: false; reason: string; notified?: boolean }): Response {
  const target = new URL(`${publicOrigin(env)}/`);
  if (outcome.ok) target.searchParams.set("slack", "connected");
  else {
    target.searchParams.set("slack", "error");
    target.searchParams.set("reason", outcome.reason);
    if (outcome.notified !== undefined) target.searchParams.set("notified", outcome.notified ? "1" : "0");
  }
  return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });
}

/**
 * What a published bot's own app hears (design 031, 6.2). The organization's Slack object verifies it, as it holds the
 * app's signing secret, and Slack is answered after it: when that fails Slack sends it again.
 */
async function botAppDelivery(request: Request, env: SlackRouteEnv, context: ExecutionContext, token: string, route: "events" | "interactions"): Promise<Response> {
  const delivery = slackDelivery(env, request, route, context);
  const address = await openAddress("slack", token, env.BLUE_CHANNEL_ENCRYPTION_KEY);
  if (!address) {
    delivery.end("rejected", { reason: UNKNOWN_ADDRESS });
    return problem(404, "not_found", "No Slack app has this address");
  }
  // Not lost when it is Slack's: it sends again what is not answered with a 200.
  if (!appRequest(address.attempt)) {
    delivery.end("rejected", { reason: TOO_MANY, app: address.attempt });
    return problem(429, "too_many_requests", "Try again in a minute");
  }
  const raw = await request.text();
  const sent = { route, raw, signature: request.headers.get("x-slack-signature") ?? "", timestamp: request.headers.get("x-slack-request-timestamp") ?? "" };
  let tries = 0;
  try {
    const { result, reason, challenge, team, kind } = await retried(() => slackOf(env, address.org).hearBotApp(address.attempt, sent), () => delivery.set({ tries: ++tries }));
    const app = address.attempt;
    if (result === "unverified") {
      delivery.end("rejected", { reason: UNVERIFIED, app });
      return problem(401, "invalid_signature", "Invalid Slack signature");
    }
    if (result === "challenge") {
      delivery.end("ignored", reason === UNSIGNED ? { app, reason } : { org: address.org, app, kind: "challenge" });
      return json({ challenge });
    }
    // An address we made, of an app that is gone here: Slack still says that it was uninstalled. Nothing is wrong, and it need not say it again.
    if (result === "unknown") delivery.end("ignored", { app, reason: APP_GONE });
    else delivery.end(result, { org: address.org, app, ...(team ? { team } : {}), ...(kind ? { kind } : {}), ...(reason ? { reason } : {}) });
    // Not lost: Slack sends it again.
    if (reason === TOO_MANY_WAITING) return problem(429, "too_many_requests", "Try again in a minute");
    return route === "events" ? json({ ok: true }) : new Response(null, { status: 200 });
  } catch (error) {
    delivery.end("failed", { org: address.org, app: address.attempt }, error);
    console.error(JSON.stringify({ level: "error", event: "slack.bot_delivery_failed", attempt: address.attempt, route, message: errorText(error) }));
    return problem(503, "unavailable", "Try again");
  }
}

/** A published bot's own app comes back from Slack's Allow page (design 031, 6.1): to that bot's page, which says how it went. */
async function botAppCallback(request: Request, env: SlackRouteEnv & ManagedAgentAuthEnv, url: URL): Promise<Response> {
  const link = await openInstallLink("slack", url.searchParams.get("state") ?? "", env.BLUE_CHANNEL_ENCRYPTION_KEY);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  if (!link || (!code && !error)) return redirect(env, { ok: false, reason: "invalid_state" });
  // Taken in the dashboard session of the owner who was given the link, and in no other: sent to someone else, it does
  // nothing, whatever they click. All of this is before Slack is asked or anything is written.
  const visitor = await signedInMember(request, env, url);
  if (visitor?.member !== link.by || visitor.org !== link.org) return redirect(env, { ok: false, reason: "other_person" });
  const page = (outcome: { ok: boolean; reason?: string }) => {
    const to = new URL(`${publicOrigin(env)}/computer/work/t/${encodeURIComponent(link.bot)}`);
    to.searchParams.set("slack", outcome.ok ? "connected" : "error");
    if (outcome.reason) to.searchParams.set("reason", outcome.reason);
    return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store" } });
  };
  // `via: "slack"`: this session does not say whether they are an admin, and Org takes no other's word for it.
  const owner: Principal = { ...installer(link.org, link.by), via: "slack" };
  if (!(await orgOf(env, link.org).botForOwnApp(owner, link.bot, "slack", "add")).ok) return page({ ok: false });
  const outcome = await slackOf(env, link.org).installBotApp(owner, link.attempt, link.returns, error ? { error } : { code: code! });
  return page(outcome.ok ? { ok: true } : { ok: false, ...(outcome.spent ? { reason: "invalid_state" } : {}) });
}

/** The person who started the install, as a member of the organization. */
function installer(org: string, subject: string): Principal {
  return { org, subject, kind: "member", via: "app", scopes: [], audiences: ["org", `member:${subject}`], admin: false, credential: { id: `slack-install:${subject}`, expiresAt: null } };
}

async function callback(env: SlackRouteEnv, url: URL): Promise<Response> {
  const fail = (reason: string) => redirect(env, { ok: false, reason });
  const slackError = url.searchParams.get("error");
  if (slackError) return fail(slackError === "access_denied" ? "access_denied" : "slack_error");
  const code = url.searchParams.get("code");
  const state = decodeInstallState(url.searchParams.get("state") ?? "");
  if (!code || !state) return fail("invalid_state");
  if (!configured(env)) return fail("not_configured");
  const org = state.accountId;
  const slack = slackOf(env, org);
  const consumed = await slack.consumeInstall(state.nonce);
  if (!consumed.ok) return fail(consumed.reason);
  let grant;
  try {
    grant = await exchangeSlackOAuthCode({ clientId: env.SLACK_COMPUTER_CLIENT_ID!, clientSecret: env.SLACK_COMPUTER_CLIENT_SECRET!, code, redirectUri: slackRedirectUri(env) });
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "slack.oauth_failed", message: errorText(error) }));
    return fail("oauth_failed");
  }
  if (grant.isEnterpriseInstall) return fail("enterprise_install_unsupported");
  if (!grant.teamId || !grant.botUserId) return fail("oauth_failed");
  // One workspace links to one organization; a holder whose token is dead no longer holds it.
  let claim = await teamRouter(env, grant.teamId).claimTeam(grant.teamId, org);
  if (!claim.ok && (await releaseRevoked(env, grant.teamId, claim.holder)) === "released") claim = await teamRouter(env, grant.teamId).claimTeam(grant.teamId, org);
  if (!claim.ok) {
    // The holder's actor DMs the person who tried and its installer; the redirect never names the holder.
    let installerNotified = false;
    if (grant.authedUserId) {
      try {
        ({ installerNotified } = await slackOf(env, claim.holder).joinRequest(grant.teamId, grant.authedUserId));
      } catch (error) {
        console.error(JSON.stringify({ level: "error", event: "slack.join_request_failed", message: errorText(error) }));
      }
    }
    return redirect(env, { ok: false, reason: "team_already_linked", notified: installerNotified });
  }
  const previousTeamId = (await slack.forHost()).slack?.teamId;
  await slack.install(installer(org, consumed.subject), {
    teamId: grant.teamId,
    teamName: grant.teamName ?? grant.teamId,
    botUserId: grant.botUserId,
    botToken: grant.accessToken,
    installerUserId: grant.authedUserId ?? "",
  });
  if (previousTeamId && previousTeamId !== grant.teamId) await releaseTeam(env, previousTeamId, org);
  await teamOrgs.remember(grant.teamId, org);
  console.log(JSON.stringify({ level: "info", event: "slack.linked", org, teamId: grant.teamId, by: consumed.subject }));
  return redirect(env, { ok: true });
}

/**
 * Unlinks `holder` from `teamId` and frees the workspace when Slack says its token is dead: released, kept (the token is
 * alive) or release_failed (the call threw). Never throws.
 */
async function releaseRevoked(env: SlackRouteEnv, teamId: string, holder: string): Promise<"released" | "kept" | "release_failed"> {
  try {
    const { unlinked } = await slackOf(env, holder).unlinkRevoked(teamId);
    if (unlinked) await releaseTeam(env, teamId, holder);
    return unlinked ? "released" : "kept";
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "slack.release_failed", holder, teamId, message: errorText(error) }));
    return "release_failed";
  }
}
