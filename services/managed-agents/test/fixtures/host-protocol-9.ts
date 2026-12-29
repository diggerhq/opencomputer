// The same message in protocol 8 and in 9, for every frame 9 changes: what the gateway's bridge must turn one into
// the other by (test/host-bridge.test.ts). Two sessions: a Slack thread's, whose key is its address, and one with no thread, whose key is its id.

import type * as Nine from "../../../../computer/contracts/host/frames.js";
import type { GatewayToHost9, HostToGateway9, UnchangedToGateway, UnchangedToHost, UNCHANGED_TO_GATEWAY, UNCHANGED_TO_HOST } from "../../../../computer/contracts/host/frames.js";
import type { ApiInput9 } from "../../../../computer/contracts/host/input.js";
import type { Harness9, Home9, SessionRole9, SessionSpec9, SessionStatus9 } from "../../../../computer/contracts/host/shapes.js";
import type { CalvinApiActor, CalvinDelta, CalvinJournalReport } from "../../src/host-protocol/api-shapes.js";
import type { CalvinApiAttachment, CalvinGatewayToHost, CalvinHostToGateway } from "../../src/host-protocol/frames.js";
import type { ModelObserved, ModelProfile, ModelRoute } from "../../src/host-protocol/model.js";
import type { CalvinPerson } from "../../src/host-protocol/person.js";
import type { CalvinPreviewRequest } from "../../src/host-protocol/previews.js";
import type { PublishedBot } from "../../src/host-protocol/workspace.js";
import type { SecretRequest, SessionSecret } from "../../src/host-protocol/secrets.js";
import type { CalvinHarness, CalvinRoleSpec, CalvinSessionSpec, CalvinSessionStatus } from "../../src/host-protocol/session.js";

type Pair<Eight, Nine> = { eight: Eight; nine: Nine };
type ToHost = Exclude<GatewayToHost9["t"] & CalvinGatewayToHost["t"], (typeof UNCHANGED_TO_HOST)[number]>;
type ToGateway = Exclude<HostToGateway9["t"] & CalvinHostToGateway["t"], (typeof UNCHANGED_TO_GATEWAY)[number]>;
/** In 9 and not before: nothing sends or takes them yet, but `preview-cleanup`. */
type Only9 = Exclude<GatewayToHost9["t"] | HostToGateway9["t"], CalvinGatewayToHost["t"] | CalvinHostToGateway["t"]>;
/** Host → gateway frames of protocols below 6, which no host sends. */
type Gone = "probed" | "model-health" | "wake";
/** Fails to compile when a frame of today's is neither in 9, nor said to be gone. */
type Missing =
  | Exclude<CalvinGatewayToHost["t"], GatewayToHost9["t"] | "probe">
  | Exclude<CalvinHostToGateway["t"], HostToGateway9["t"] | Gone>;
export const noFrameForgotten: [Missing] extends [never] ? true : Missing = true;

/** Every field written out with whether it may be absent, which being assignable to each other does not see. */
type Plain<T> = T extends readonly (infer E)[] ? Plain<E>[] : T extends object ? { [K in keyof T]-?: [{} extends Pick<T, K> ? "may be absent" : "always", Plain<T[K]>] } : T;
type Same<A, B> = [Plain<A>, Plain<B>] extends [Plain<B>, Plain<A>] ? true : false;
/** The frames 9 does not change are declared on both sides until the floor is 9: names each that is not the same in both, and each part in `Carried`. */
type Drifted =
  | { [T in UnchangedToHost["t"]]: Same<Extract<UnchangedToHost, { t: T }>, Extract<CalvinGatewayToHost, { t: T }>> extends true ? never : T }[UnchangedToHost["t"]]
  | { [T in UnchangedToGateway["t"]]: Same<Extract<UnchangedToGateway, { t: T }>, Extract<CalvinHostToGateway, { t: T }>> extends true ? never : T }[UnchangedToGateway["t"]]
  | Exclude<UnchangedToHost["t"], (typeof UNCHANGED_TO_HOST)[number]>
  | Exclude<UnchangedToGateway["t"], (typeof UNCHANGED_TO_GATEWAY)[number]>
  | { [K in keyof Carried]: Carried[K] extends true ? never : K }[keyof Carried];
export const noFrameDrifted: [Drifted] extends [never] ? true : Drifted = true;

type To9<T extends GatewayToHost9["t"]> = Extract<GatewayToHost9, { t: T }>;
type From9<T extends HostToGateway9["t"]> = Extract<HostToGateway9, { t: T }>;
type WelcomeChanged = "protocol" | "credentials" | "people" | "models";
/**
 * What a frame 9 does change still carries as it was: the bridge passes each through untouched, so it too is declared
 * on both sides until the floor is 9. A field added to one alone would compile, and a host at 9 would never hear of it.
 */
type Carried = {
  welcome: Same<Omit<To9<"welcome">, WelcomeChanged>, Omit<Extract<CalvinGatewayToHost, { t: "welcome" }>, WelcomeChanged>>;
  secret: Same<Nine.SessionSecret9, SessionSecret>;
  secretRequest: Same<Nine.SecretRequest9, SecretRequest>;
  attachment: Same<Nine.Attachment9, CalvinApiAttachment>;
  actor: Same<Nine.Actor9, CalvinApiActor>;
  journalReport: Same<Nine.JournalReport9, CalvinJournalReport>;
  profile: Same<Nine.ModelProfile9, ModelProfile>;
  profileRoute: Same<Nine.ProfileRoute9, Omit<Extract<ModelRoute, { mode: "profile" }>, "owner">>;
  refuseRoute: Same<Nine.RefuseRoute9, Extract<ModelRoute, { mode: "refuse" }>>;
  observed: Same<Omit<Nine.ModelObserved9, "sessionId">, Omit<ModelObserved, "sessionKey">>;
  delta: Same<Nine.Delta9, CalvinDelta>;
  checkedOut: Same<From9<"checked-out">, Extract<CalvinHostToGateway, { t: "checked-out" }>>;
  token: Same<Omit<From9<"token">, "sessionId">, Omit<Extract<CalvinHostToGateway, { t: "token" }>, "sessionKey">>;
  previewRequest: Same<From9<"preview">["req"], CalvinPreviewRequest>;
  harness: Same<Harness9, CalvinHarness>;
  role: Same<SessionRole9, CalvinRoleSpec>;
  status: Same<SessionStatus9, CalvinSessionStatus>;
};

export const SLACK_KEY = "T01ACME:C0GENERAL1:1791000000.000100";
export const SLACK_ID = "cs_4k7m2p9q3r8s5t6v";
export const PLAIN_ID = "cs_8h3j6n2w7x4y9z5b";

const linked: CalvinPerson = { slackUserId: "U03ANA", userId: "usr_ana", dir: "slack-u03ana", gitName: "Ana via Computer", gitEmail: "ana@example.com" };
const linked9: Home9 = { dir: "slack-u03ana", gitName: "Ana via Computer", gitEmail: "ana@example.com" };
const unlinked: CalvinPerson = { slackUserId: "U04BO", dir: "slack-u04bo", gitName: "Computer", gitEmail: "u04bo@users.noreply.opencomputer.dev" };
const unlinked9: Home9 = { dir: "slack-u04bo", gitName: "Computer", gitEmail: "u04bo@users.noreply.opencomputer.dev" };
const member: CalvinPerson = { slackUserId: "", userId: "usr_cy", name: "Cy", email: "cy@example.com", dir: "user-usr_cy", gitName: "Cy via Computer", gitEmail: "cy@example.com" };
const member9: Home9 = { name: "Cy", email: "cy@example.com", dir: "user-usr_cy", gitName: "Cy via Computer", gitEmail: "cy@example.com" };

const slackOrigin: SessionSpec9["origin"] = { type: "slack", slack: { teamId: "T01ACME", channelId: "C0GENERAL1", channelName: null, threadTs: "1791000000.000100", url: null } };

export const bot: PublishedBot = { id: "cs_2b5d8f1g4h7j0k3m", revision: 4, repos: [{ name: "web", remote: "https://github.com/acme/web.git" }] };
const botHome: Home9 = { name: "Triage", dir: `bot-${bot.id}`, gitName: "Triage via Computer", gitEmail: "triage@users.noreply.opencomputer.dev" };

/** Every kind of spec: a linked owner's thread, an unlinked owner's, a session with none, a Slack thread's child, which has its origin and no thread, and one beneath a published bot. */
export const specs: Record<"slack" | "unlinked" | "plain" | "child" | "bot", Pair<CalvinSessionSpec, SessionSpec9>> = {
  slack: {
    eight: { key: SLACK_KEY, kind: "thread", channel: "C0GENERAL1", threadTs: "1791000000.000100", teamId: "T01ACME", sessionId: SLACK_ID, origin: { type: "slack" }, owner: linked, title: "Fix login", mode: "bypassPermissions", metadata: {}, sdkSessionId: "sdk-1" },
    nine: {
      sessionId: SLACK_ID, storage: { dir: "T01ACME-C0GENERAL1-1791000000-000100", codexName: "6e347c13a480b49f700e7ec0" }, origin: slackOrigin, owner: { id: "usr_ana", ...linked9 },
      delivery: { mode: "slack", generation: 0, surfaceId: "sf_1", team: "T01ACME", channel: "C0GENERAL1", threadTs: "1791000000.000100", buttonAddress: SLACK_KEY, ownerSlackId: "U03ANA" },
      title: "Fix login", mode: "bypassPermissions", metadata: {}, sdkSessionId: "sdk-1",
    },
  },
  unlinked: {
    eight: { key: SLACK_KEY, kind: "thread", channel: "C0GENERAL1", threadTs: "1791000000.000100", teamId: "T01ACME", sessionId: SLACK_ID, origin: { type: "slack" }, owner: unlinked, title: "Fix login", mode: "plan" },
    nine: {
      sessionId: SLACK_ID, storage: { dir: "T01ACME-C0GENERAL1-1791000000-000100", codexName: "6e347c13a480b49f700e7ec0" }, origin: slackOrigin, owner: { id: "slack:T01ACME:U04BO", ...unlinked9 },
      delivery: { mode: "slack", generation: 0, surfaceId: "sf_1", team: "T01ACME", channel: "C0GENERAL1", threadTs: "1791000000.000100", buttonAddress: SLACK_KEY, ownerSlackId: "U04BO" },
      title: "Fix login", mode: "plan",
    },
  },
  plain: {
    eight: { key: PLAIN_ID, kind: "api", sessionId: PLAIN_ID, origin: { type: "opc", client: "opc/0.1.0" }, owner: member, title: "Bump deps", mode: "bypassPermissions", model: "claude-opus-5-6", effort: "high", speed: "fast", harness: "claude", role: { name: "track", trackId: "tk_1" } },
    nine: { sessionId: PLAIN_ID, storage: { dir: "cs-8h3j6n2w7x4y9z5b", codexName: "94973c3b725c2d3bae3405f9" }, origin: { type: "opc", client: "opc/0.1.0" }, owner: { id: "usr_cy", ...member9 }, delivery: { mode: "plain", generation: 0 }, title: "Bump deps", mode: "bypassPermissions", model: "claude-opus-5-6", effort: "high", speed: "fast", harness: "claude", role: { name: "track", trackId: "tk_1" } },
  },
  child: {
    eight: { key: PLAIN_ID, kind: "api", sessionId: PLAIN_ID, origin: { type: "slack" }, owner: linked, title: "Child", mode: "bypassPermissions" },
    nine: { sessionId: PLAIN_ID, storage: { dir: "cs-8h3j6n2w7x4y9z5b", codexName: "94973c3b725c2d3bae3405f9" }, origin: { type: "slack" }, owner: { id: "usr_ana", ...linked9 }, delivery: { mode: "plain", generation: 0 }, title: "Child", mode: "bypassPermissions" },
  },
  bot: {
    eight: { key: PLAIN_ID, kind: "api", sessionId: PLAIN_ID, origin: { type: "opc" }, owner: { slackUserId: "", userId: `bot:${bot.id}`, ...botHome }, title: "Triage", mode: "bypassPermissions" },
    nine: { sessionId: PLAIN_ID, storage: { dir: "cs-8h3j6n2w7x4y9z5b", codexName: "94973c3b725c2d3bae3405f9" }, origin: { type: "opc" }, owner: { id: `bot:${bot.id}`, ...botHome }, delivery: { mode: "plain", generation: 0 }, title: "Triage", mode: "bypassPermissions" },
  },
};

const actor = { id: "usr_cy", name: null, via: "app", client: null };
const secrets = [{ name: "NPM_TOKEN", value: "fixture", scope: "session" as const }];
const route = { mode: "profile" as const, profile: "openrouter", vars: { key: "fixture" }, key: "k1" };
const noRoute = { mode: "refuse" as const, reason: "No model credential is configured for this computer." };
/** The Slack thread's surfaces: two, so the one written to has to be found. */
export const surfaces = [
  { id: "sf_0", kind: "app", link: { slack: null, client: "app" }, since: "2026-12-27T00:00:00.000Z" },
  { id: "sf_1", kind: "slack", link: { slack: { team: "T01ACME", channel: "C0GENERAL1", ts: "1791000000.000100" }, client: null }, since: "2026-12-27T00:00:00.000Z" },
];
const slackActor = { id: "usr_ana", name: null, via: "slack", client: null };
const turn = { userId: "U03ANA", ts: "1791000001.000200", files: [{ id: "F1", name: "a.png" }], mentioned: true };

export const toHost: { [T in ToHost]: Array<Pair<Extract<CalvinGatewayToHost, { t: T }>, Extract<GatewayToHost9, { t: T }>>> } = {
  welcome: [
    {
      eight: { t: "welcome", protocol: 8, credentials: { slackBotToken: "xoxb-fixture", slackBotUserId: "U0BOT", teamId: "T01ACME" }, people: [linked, unlinked], models: { claude: route }, wire: { key: "d2lyZQ" } },
      nine: { t: "welcome", protocol: 9, credentials: { slack: { botToken: "xoxb-fixture", botUserId: "U0BOT", teamId: "T01ACME" } }, people: [linked9, unlinked9], models: { claude: route, codex: noRoute }, wire: { key: "d2lyZQ" } },
    },
    // A pool computer, or an organization without Slack.
    { eight: { t: "welcome", protocol: 8, credentials: { slackBotToken: "", slackBotUserId: "" }, people: [] }, nine: { t: "welcome", protocol: 9, credentials: { slack: null }, people: [], models: { claude: noRoute, codex: noRoute } } },
  ],
  people: [{ eight: { t: "people", people: [unlinked, member] }, nine: { t: "people", people: [unlinked9, member9] } }],
  credentials: [
    { eight: { t: "credentials", credentials: { slackBotToken: "xoxb-fixture", slackBotUserId: "U0BOT" }, models: { codex: { mode: "refuse", reason: "Connect ChatGPT." } } }, nine: { t: "credentials", credentials: { slack: { botToken: "xoxb-fixture", botUserId: "U0BOT" } }, models: { claude: noRoute, codex: { mode: "refuse", reason: "Connect ChatGPT." } } } },
  ],
  secrets: [{ eight: { t: "secrets", sessionKey: SLACK_KEY, secrets, secretsRev: 7 }, nine: { t: "secrets", sessionId: SLACK_ID, secrets, secretsRev: 7 } }],
  "connection-granted": [{ eight: { t: "connection-granted", sessionKey: SLACK_KEY, service: "linear" }, nine: { t: "connection-granted", sessionId: SLACK_ID, service: "linear" } }],
  model: [
    { eight: { t: "model", sessionKey: SLACK_KEY, model: { ...route, owner: "U03ANA" } }, nine: { t: "model", sessionId: SLACK_ID, model: route } },
    { eight: { t: "model", sessionKey: SLACK_KEY, model: { mode: "managed" } }, nine: { t: "model", sessionId: SLACK_ID, model: { mode: "default" } } },
  ],
  start: [
    { eight: { t: "start", id: "r1", session: specs.plain.eight, role: { name: "track", trackId: "tk_1" }, epoch: 2, lastSeq: 14, secrets, secretsRev: 7 }, nine: { t: "start", id: "r1", session: specs.plain.nine, epoch: 2, lastSeq: 14, secrets, secretsRev: 7 } },
    { eight: { t: "start", id: "r2", session: specs.slack.eight, role: null, epoch: 1, lastSeq: 0 }, nine: { t: "start", id: "r2", session: specs.slack.nine, epoch: 1, lastSeq: 0 } },
    { eight: { t: "start", id: "r14", session: specs.bot.eight, bot, epoch: 1, lastSeq: 0 }, nine: { t: "start", id: "r14", session: specs.bot.nine, bot, epoch: 1, lastSeq: 0 } },
  ],
  api: [
    {
      eight: { t: "api", id: "r3", sessionId: SLACK_ID, method: "turns.send", params: { sessionId: SLACK_ID, input: "hi" }, actor, member: "usr_cy", idempotencyKey: "tn_1", session: specs.slack.eight, epoch: 1, lastSeq: 3, secrets, secretsRev: 7, model: route },
      nine: { t: "api", id: "r3", sessionId: SLACK_ID, method: "turns.send", params: { sessionId: SLACK_ID, input: "hi" }, actor, member: "usr_cy", idempotencyKey: "tn_1", session: specs.slack.nine, epoch: 1, lastSeq: 3, secrets, secretsRev: 7, model: route },
    },
    // From Slack: what the message was is beside the params, with whose rights it has. The surfaces are in the spec's delivery.
    {
      eight: { t: "api", id: "r12", sessionId: SLACK_ID, method: "turns.send", params: { sessionId: SLACK_ID, input: "look", slack: turn }, actor: slackActor, member: "usr_ana", session: specs.slack.eight, surfaceId: "sf_1", surfaces },
      nine: { t: "api", id: "r12", sessionId: SLACK_ID, method: "turns.send", params: { sessionId: SLACK_ID, input: "look" }, input: { authority: "owner", as: "slack-turn", turn } satisfies ApiInput9, actor: slackActor, member: "usr_ana", session: specs.slack.nine, surfaceId: "sf_1" },
    },
    {
      eight: { t: "api", id: "r13", sessionId: SLACK_ID, method: "asks.answer", params: { sessionId: SLACK_ID, askId: "ask_1", slack: { userId: "U04BO", value: "allow" } }, actor: { ...slackActor, id: "slack:T01ACME:U04BO" }, member: "slack:T01ACME:U04BO", session: specs.slack.eight },
      nine: { t: "api", id: "r13", sessionId: SLACK_ID, method: "asks.answer", params: { sessionId: SLACK_ID, askId: "ask_1" }, input: { authority: "driver", as: "slack-press", press: { userId: "U04BO", value: "allow" } } satisfies ApiInput9, actor: { ...slackActor, id: "slack:T01ACME:U04BO" }, member: "slack:T01ACME:U04BO", session: specs.slack.nine },
    },
    {
      eight: { t: "api", id: "r15", sessionId: PLAIN_ID, method: "turns.send", params: { sessionId: PLAIN_ID, input: "hi" }, actor, member: "usr_cy", session: specs.bot.eight, bot },
      nine: { t: "api", id: "r15", sessionId: PLAIN_ID, method: "turns.send", params: { sessionId: PLAIN_ID, input: "hi" }, actor, member: "usr_cy", session: specs.bot.nine, bot },
    },
    // No spec: the host knows the session.
    { eight: { t: "api", id: "r4", sessionId: PLAIN_ID, method: "sessions.suspend", params: { sessionId: PLAIN_ID }, actor, member: "platform" }, nine: { t: "api", id: "r4", sessionId: PLAIN_ID, method: "sessions.suspend", params: { sessionId: PLAIN_ID }, actor, member: "platform" } },
  ],
};

const observed = { key: "k1", profile: "openrouter", status: 429, headers: { "retry-after": "5" } };

/** `nine` may say more than `eight` can: a report's `delivery` and `features` stay on it, unread; a delta's `afterSeq` is carried as it is, for the thread writer. */
export const toGateway: { [T in ToGateway]: Array<Pair<Extract<CalvinHostToGateway, { t: T }>, Extract<HostToGateway9, { t: T }>>> } = {
  hello: [
    {
      eight: { t: "hello", protocol: 8, hostId: "h1", version: "abc", sessions: [{ key: SLACK_KEY, sessionId: SLACK_ID, status: "busy", subagents: 2 }, { key: PLAIN_ID, sessionId: PLAIN_ID, status: "idle" }], journals: [{ sessionId: SLACK_ID, epoch: 1, lastSeq: 9 }] },
      nine: { t: "hello", protocol: 9, hostId: "h1", version: "abc", sessions: [{ sessionId: SLACK_ID, status: "busy", subagents: 2, delivery: { mode: "slack", generation: 0, surfaceId: "sf_1" } }, { sessionId: PLAIN_ID, status: "idle" }], journals: [{ sessionId: SLACK_ID, epoch: 1, lastSeq: 9 }], features: [] },
    },
  ],
  session: [
    { eight: { t: "session", report: { key: SLACK_KEY, sessionId: SLACK_ID, status: "idle", sdkSessionId: "sdk-1", model: "claude-opus-5-6", speed: "fast", mode: "plan" } }, nine: { t: "session", report: { sessionId: SLACK_ID, status: "idle", sdkSessionId: "sdk-1", model: "claude-opus-5-6", speed: "fast", mode: "plan", delivery: { mode: "slack", generation: 0 } } } },
  ],
  token: [
    { eight: { t: "token", id: "r5", sessionKey: SLACK_KEY, kind: "opencomputer" }, nine: { t: "token", id: "r5", sessionId: SLACK_ID, kind: "opencomputer" } },
    // A shared helper: no session, before or after.
    { eight: { t: "token", id: "r6", repos: ["acme/web"] }, nine: { t: "token", id: "r6", repos: ["acme/web"] } },
    { eight: { t: "token", id: "r7", kind: "thread-history", history: "slack-u03ana/T01ACME-C0GENERAL1-1791000000-000100/turns.json" }, nine: { t: "token", id: "r7", kind: "thread-history", history: "slack-u03ana/T01ACME-C0GENERAL1-1791000000-000100/turns.json" } },
  ],
  "checked-out": [{ eight: { t: "checked-out", sessionId: SLACK_ID, repos: ["acme/web"] }, nine: { t: "checked-out", sessionId: SLACK_ID, repos: ["acme/web"] } }],
  preview: [{ eight: { t: "preview", id: "r8", from: PLAIN_ID, req: { port: 3000 } }, nine: { t: "preview", id: "r8", sessionId: PLAIN_ID, req: { port: 3000 } } }],
  unpreview: [{ eight: { t: "unpreview", id: "r9", from: SLACK_KEY, req: { name: "demo" } }, nine: { t: "unpreview", id: "r9", sessionId: SLACK_ID, req: { name: "demo" } } }],
  "secret-request": [{ eight: { t: "secret-request", id: "r10", from: SLACK_KEY, req: { name: "NPM_TOKEN", reason: "publish" } }, nine: { t: "secret-request", id: "r10", sessionId: SLACK_ID, req: { name: "NPM_TOKEN", reason: "publish" } } }],
  "connection-request": [{ eight: { t: "connection-request", id: "r11", from: SLACK_KEY, req: { service: "linear", reason: "file it" } }, nine: { t: "connection-request", id: "r11", sessionId: SLACK_ID, req: { service: "linear", reason: "file it" } } }],
  "out-of-credits": [{ eight: { t: "out-of-credits", sessionKey: SLACK_KEY }, nine: { t: "out-of-credits", sessionId: SLACK_ID } }],
  "model-bound": [{ eight: { t: "model-bound", sessionKey: SLACK_KEY, mode: "profile", profile: "openrouter", key: "k1" }, nine: { t: "model-bound", sessionId: SLACK_ID, mode: "profile", profile: "openrouter", key: "k1" } }],
  "model-observed": [{ eight: { t: "model-observed", sessionKey: SLACK_KEY, ...observed }, nine: { t: "model-observed", sessionId: SLACK_ID, ...observed } }],
  "model-denied": [{ eight: { t: "model-denied", sessionKey: SLACK_KEY, model: "claude-opus-5-6", fallbackTo: "claude-sonnet-5-6" }, nine: { t: "model-denied", sessionId: SLACK_ID, model: "claude-opus-5-6", fallbackTo: "claude-sonnet-5-6" } }],
  delta: [
    {
      eight: { t: "delta", sessionId: PLAIN_ID, epoch: 1, deltas: [{ type: "message.delta", sessionId: PLAIN_ID, turnId: "tn_1", data: { blockId: "blk_1", text: "Hel" }, offset: 0, afterSeq: 4 }] },
      nine: { t: "delta", sessionId: PLAIN_ID, epoch: 1, deltas: [{ type: "message.delta", sessionId: PLAIN_ID, turnId: "tn_1", data: { blockId: "blk_1", text: "Hel" }, offset: 0, afterSeq: 4 }] },
    },
  ],
};

type Of<T extends string> = Extract<GatewayToHost9 | HostToGateway9, { t: T }>;

/**
 * What only 9 has. Two traces the shapes must be able to tell: a Slack post accepted at seq 12 whose runner died before
 * its receipt was kept (`blocked`, not `drained`), and "A" after event 4 with "B" after 6 in one delta (`afterSeq` 6).
 */
export const only9: { [T in Only9]: Array<Of<T>> } = {
  "delivery-drain": [{ t: "delivery-drain", id: "r20", sessionId: SLACK_ID, generation: 1, surfaceId: "sf_1" }],
  "delivery-drained": [
    { t: "delivery-drained", id: "r20", sessionId: SLACK_ID, generation: 1, surfaceId: "sf_1", state: "running", through: 11 },
    { t: "delivery-drained", id: "r20", sessionId: SLACK_ID, generation: 1, surfaceId: "sf_1", state: "blocked", through: 11, reason: "a post at 12 has no receipt", receipts: "rc_1" },
    { t: "delivery-drained", id: "r20", sessionId: SLACK_ID, generation: 1, surfaceId: "sf_1", state: "drained", through: 12, receipts: "rc_2" },
  ],
  "open-blocks": [{ t: "open-blocks", id: "r21", sessionId: PLAIN_ID }],
  "open-blocks-result": [
    { t: "open-blocks-result", id: "r21", sessionId: PLAIN_ID, result: { epoch: 1, afterSeq: 6, blocks: [{ type: "message.delta", turnId: "tn_1", data: { blockId: "blk_1", text: "AB" }, offset: 0, whole: true }] } },
    { t: "open-blocks-result", id: "r22", sessionId: PLAIN_ID, result: "unavailable" },
  ],
  "preview-cleanup": [
    { t: "preview-cleanup", id: "r23", name: "demo", registered: { sessionId: SLACK_ID } },
    { t: "preview-cleanup", id: "r24", name: "demo", registered: { runnerKey: SLACK_KEY } },
    { t: "preview-cleanup", id: "r25", name: "demo", registered: { port: 30001 } },
    { t: "preview-cleanup", id: "r26", name: "demo", registered: null },
  ],
  "preview-cleaned": [{ t: "preview-cleaned", id: "r23", outcome: "released" }],
};
