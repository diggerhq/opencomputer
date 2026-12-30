// Session API writes resolve the owner's model seat before a runner starts,
// just as Slack deliveries do. The model frame precedes the API frame so the
// host never falls back to the organization's Claude route for a Codex model.

import { harnessOnProfile } from "./harnesses.js";
import type { AgentHealth, ExpiredToken, ModelAccess, RouteReason } from "./model-access.js";
import { webOwner } from "./model-access.js";
import type { CalvinApiError } from "../../../../host-protocol/api-shapes.js";
import type { CalvinGatewayToHost } from "../../../../host-protocol/frames.js";
import type { ModelProfile, ModelRoute } from "../../../../host-protocol/model.js";
import type { CalvinHarness, CalvinSessionSpec } from "../../../../host-protocol/session.js";
import { workOsUserOf } from "../../../../ids/session-ids.js";

/**
 * `model`: the route an `api` or `start` frame carries (protocol 6). `refused`: the route itself was `refuse`.
 * `reason`: why model access chose the route (`subscription` when the owner's seat serves it), when it was asked.
 * `platform`: a published bot's, on the platform's models.
 */
export type RoutedApiSession = { session: CalvinSessionSpec; error?: CalvinApiError; model?: ModelRoute; refused?: true; reason?: RouteReason; platform?: true };

/** The route could not be sent: the host left. */
const DISCONNECTED: CalvinApiError = { code: "computer_unavailable", status: 503, message: "The computer disconnected. Retry the request.", retryable: true };

/** The Slack user of a `slack:<team>:<user>` subject. */
const slackUserOf = (subject: string | undefined): string | undefined => (subject?.startsWith("slack:") ? subject.split(":").pop() : undefined);

/**
 * The dashboard user id behind a member id (`usr_…`), which model access keys people by. `workOsUserOf`
 * inverts only WorkOS ids; the Computer also knows the hashed members (`usr_x…`) of the dashboard users
 * who called it (work 157).
 */
export type DashboardUserOf = (member: string) => string | null | undefined;

/** The Slack user a dashboard member (`usr_…`) linked (work 083), if any. */
export function linkedSlackUser(access: ModelAccess, member: string | undefined, userOf: DashboardUserOf = workOsUserOf): string | undefined {
  const user = member && userOf(member);
  return user ? access.agents.view(user).linkedSlackUser?.id : undefined;
}

/** The subscription identity shared by a dashboard member and their Slack login. */
export function apiSubscriptionOwner(access: ModelAccess, member: string | undefined, userOf: DashboardUserOf = workOsUserOf): string | undefined {
  const user = member && userOf(member);
  return user ? linkedSlackUser(access, member, userOf) ?? webOwner(user) : undefined;
}

/** The harness a session named by its model runs on; undefined when the model does not say. */
function harnessOfModel(model: string | undefined): CalvinHarness | undefined {
  return model?.startsWith("gpt-") ? "codex" : model?.startsWith("claude-") ? "claude" : undefined;
}

/** The harness of a session: its model's, else the one it was started with. */
export const harnessOf = (access: ModelAccess, session: { key: string; model?: string | null }): CalvinHarness =>
  harnessOfModel(session.model ?? undefined) ?? access.models.harness(session.key);

/**
 * Whose seat a member's own plan for `harness` is, when it can serve now: the plan `GET /me` shows them. Known without
 * a host, so a turn's admission asks it before the computer is woken.
 */
export function servingSeat(access: ModelAccess, member: string | null, harness: CalvinHarness, userOf: DashboardUserOf = workOsUserOf): string | undefined {
  const user = member && userOf(member);
  const plan = user ? access.agents.view(user).subscriptions[harness] : null;
  const serves = plan && (plan.health === "ok" || plan.health === "unchecked" || plan.plans?.some((p) => p.active));
  return serves ? apiSubscriptionOwner(access, member!, userOf) : undefined;
}

/** A published bot's route on its owner's own plan for `harness`; undefined where it cannot serve. */
export async function botOwnersRoute(
  access: ModelAccess,
  key: string,
  owner: string | null,
  harness: CalvinHarness,
  userOf?: DashboardUserOf,
  expired: ExpiredToken = "wait",
): Promise<ModelRoute | undefined> {
  const seat = servingSeat(access, owner, harness, userOf);
  if (!seat) return undefined;
  // Model access routes by the harness it has for the session.
  access.models.setHarness(key, harness);
  const routed = await access.models.forDelivery({ key, ownerId: seat }, seat, expired);
  // Any other reason is where it would send a person whose seat cannot serve, which for a bot is not its to decide.
  return routed?.reason === "subscription" && routed.route.mode !== "refuse" ? routed.route : undefined;
}

/**
 * A published bot's session (design 031 3.2, "Models"): what its organization has, which is what it connected and then
 * the platform's models on its credits; then its owner's own plan. Whoever posted is never asked: no plan but the
 * owner's is looked at. `platformSpent`: the platform's provider refused a turn of any of the organization's bots
 * for credits a moment ago, so the owner's plan goes before it; where that cannot serve, the platform is still asked.
 * `seated`: told whether the owner's plan serves it, before the host is told the route.
 */
export async function routeBotSession(
  deps: {
    access: ModelAccess;
    owner: string;
    userOf?: DashboardUserOf;
    organization: (harness: CalvinHarness) => Promise<ModelRoute | undefined>;
    platform: (harness: CalvinHarness) => Promise<ModelRoute>;
    platformSpent: () => boolean;
    seated: (own: boolean) => void;
    send: (frame: CalvinGatewayToHost) => boolean;
  },
  session: CalvinSessionSpec,
): Promise<RoutedApiSession> {
  const { access } = deps;
  const harness = harnessOf(access, session);
  // One its host cannot run is no route.
  const found = await deps.organization(harness);
  const connected = found && found.mode !== "refuse" ? found : undefined;
  const owners = () => botOwnersRoute(access, session.key, deps.owner, harness, deps.userOf);
  const spent = !connected && deps.platformSpent();
  let own = spent ? await owners() : undefined;
  const platform = connected || own ? undefined : await deps.platform(harness);
  if (platform?.mode === "refuse" && !spent) own = await owners();
  deps.seated(own !== undefined);
  const route = (own ?? connected ?? platform)!;
  if (route.mode === "refuse") return { session, refused: true, error: { code: "model_unavailable", status: 403, message: route.reason } };
  if (!deps.send({ t: "model", sessionKey: session.key, model: route })) return { session, error: DISCONNECTED };
  return { session: { ...session, harness }, model: route, ...(own ? { reason: "subscription" as const } : platform ? { platform: true as const } : {}) };
}

/**
 * The subscription a member's threads run on, as `GET /me` gives it to every client. `fallback`: what runs their
 * threads while it cannot: the organization's own key or subscription, our credits, or nothing (they are refused).
 */
export type MemberSubscription = {
  provider: "claude" | "codex";
  health: AgentHealth;
  limitedUntil: string | null;
  activePlan?: string;
  fallback: "personal" | "organization" | "credits" | "none";
};

/** Null: they have none connected, or chose to run on credits. `orgServes`: whether the organization's own credential for that provider is usable. */
export async function memberSubscription(
  access: ModelAccess,
  user: string,
  orgServes: (provider: "anthropic" | "openai") => Promise<boolean>,
): Promise<MemberSubscription | null> {
  const { choice, subscription } = access.agents.view(user);
  if (!subscription || choice === "credits") return null;
  const { provider, health, limitedUntil } = subscription;
  const codex = provider === "codex";
  const active = subscription.plans?.find(p => p.active);
  if (!codex && active && (health === "limited" || health === "invalid")) {
    return { provider, health, limitedUntil: limitedUntil ?? null, fallback: "personal", activePlan: active.label };
  }
  // As the seat's route decides it: a Codex thread leaves its seat for our models only at a usage limit.
  const managed = access.models.policy?.().fallback !== "none" && (!codex || health === "limited");
  const own = (await orgServes(codex ? "openai" : "anthropic")) || (codex && managed && (await orgServes("anthropic")));
  return { provider, health, limitedUntil: limitedUntil ?? null, fallback: own ? "organization" : managed ? "credits" : "none" };
}

export async function routeApiSession(
  deps: {
    access: ModelAccess;
    profiles: () => ModelProfile[] | undefined;
    send: (frame: CalvinGatewayToHost) => boolean;
    /** Member → dashboard user; `workOsUserOf` when absent. */
    userOf?: DashboardUserOf;
  },
  session: CalvinSessionSpec,
  member?: string,
  slackUser?: string,
): Promise<RoutedApiSession> {
  const ownerOf = (id: string | undefined) => apiSubscriptionOwner(deps.access, id, deps.userOf);
  const owner = session.owner.slackUserId || ownerOf(session.owner.userId);
  let wanted = deps.access.models.harness(session.key);
  if (session.kind === "api") wanted = harnessOfModel(session.model) ?? wanted;
  // An API identity that is no known dashboard user has no personal subscription to resolve.
  if (!owner) return wanted === "codex"
    ? { session, error: { code: "model_unavailable", status: 403, message: "This model requires a linked Codex connection." } }
    : { session };
  deps.access.models.setHarness(session.key, wanted);
  // A Slack turn names its poster outright: a linked person's member id need not map back through people_links.
  const poster = slackUser ?? (!member || member === session.owner.userId ? owner : slackUserOf(member) ?? ownerOf(member) ?? webOwner(member));
  const { route, reason } = await deps.access.models.forDelivery({ key: session.key, ownerId: owner }, poster);
  if (route.mode === "refuse") return { session, refused: true, reason, error: { code: "model_unavailable", status: 403, message: route.reason } };
  const harness = route.mode === "subscription"
    ? route.provider === "chatgpt" ? "codex" : "claude"
    : route.mode === "profile" ? harnessOnProfile(deps.profiles(), route.profile, wanted) : "claude";
  if (wanted === "codex" && harness !== "codex") {
    return { session, error: { code: "model_unavailable", status: 403, message: "This model requires an available Codex connection. Connect ChatGPT or select a Claude model." } };
  }
  // The public build has no subscription router. Its managed credentials are
  // already in welcome; no per-session override is needed for that route.
  if (route.mode === "managed") return { session: { ...session, harness }, reason };
  if (!deps.send({ t: "model", sessionKey: session.key, model: route })) {
    return { session, error: DISCONNECTED };
  }
  deps.access.models.noteSent(session.key, route);
  return { session: { ...session, harness }, model: route, reason };
}
