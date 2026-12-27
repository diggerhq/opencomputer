// The same message in protocol 8 and in 9, for every frame 9 changes: what the gateway's bridge must turn one into
// the other by. Two sessions: a Slack thread's, whose key is its address, and one with no thread, whose key is its id.

import type { CalvinGatewayToHost, CalvinHostToGateway } from "../../src/host-protocol/frames.js";
import type { CalvinPerson } from "../../src/host-protocol/person.js";
import type { GatewayToHost9, HostToGateway9, Person9, UNCHANGED_TO_GATEWAY, UNCHANGED_TO_HOST, GONE_TO_GATEWAY } from "../../src/host-protocol/protocol-9.js";
import type { CalvinSessionSpec } from "../../src/host-protocol/session.js";
import type { SessionSpec9 } from "../../src/host-protocol/protocol-9.js";

type Pair<Eight, Nine> = { eight: Eight; nine: Nine };
type ToHost = Exclude<GatewayToHost9["t"], (typeof UNCHANGED_TO_HOST)[number]>;
type ToGateway = Exclude<HostToGateway9["t"], (typeof UNCHANGED_TO_GATEWAY)[number]>;
/** Fails to compile when a frame of today's is neither in 9, nor said to be gone. */
type Missing =
  | Exclude<CalvinGatewayToHost["t"], GatewayToHost9["t"] | "probe">
  | Exclude<CalvinHostToGateway["t"], HostToGateway9["t"] | (typeof GONE_TO_GATEWAY)[number]>;
export const noFrameForgotten: [Missing] extends [never] ? true : Missing = true;

export const SLACK_KEY = "T01ACME:C02GENERAL:1791000000.000100";
export const SLACK_ID = "cs_4k7m2p9q3r8s5t6v";
export const PLAIN_ID = "cs_8h3j6n2w7x4y9z5b";

const linked: CalvinPerson = { slackUserId: "U03ANA", userId: "usr_ana", dir: "slack-u03ana", gitName: "Ana via Computer", gitEmail: "ana@example.com" };
const linked9: Person9 = { id: "usr_ana", dir: "slack-u03ana", gitName: "Ana via Computer", gitEmail: "ana@example.com" };
const unlinked: CalvinPerson = { slackUserId: "U04BO", dir: "slack-u04bo", gitName: "Computer", gitEmail: "u04bo@users.noreply.opencomputer.dev" };
const unlinked9: Person9 = { id: "slack:T01ACME:U04BO", dir: "slack-u04bo", gitName: "Computer", gitEmail: "u04bo@users.noreply.opencomputer.dev" };
const member: CalvinPerson = { slackUserId: "", userId: "usr_cy", name: "Cy", email: "cy@example.com", dir: "user-usr_cy", gitName: "Cy via Computer", gitEmail: "cy@example.com" };
const member9: Person9 = { id: "usr_cy", name: "Cy", email: "cy@example.com", dir: "user-usr_cy", gitName: "Cy via Computer", gitEmail: "cy@example.com" };

/** Every kind of spec: a linked owner's thread, an unlinked owner's, a session with none, and a Slack thread's child, which has its origin and no thread. */
export const specs: Record<"slack" | "unlinked" | "plain" | "child", Pair<CalvinSessionSpec, SessionSpec9>> = {
  slack: {
    eight: { key: SLACK_KEY, kind: "thread", channel: "C02GENERAL", threadTs: "1791000000.000100", teamId: "T01ACME", sessionId: SLACK_ID, origin: { type: "slack" }, owner: linked, title: "Fix login", mode: "bypassPermissions", metadata: {}, sdkSessionId: "sdk-1" },
    nine: {
      sessionId: SLACK_ID, storage: { dir: "T01ACME-C02GENERAL-1791000000-000100", codexName: "07d1cd1ef3e4b4f556aa06ad" }, origin: { type: "slack" }, owner: linked9,
      delivery: { mode: "slack", team: "T01ACME", channel: "C02GENERAL", threadTs: "1791000000.000100", buttonAddress: SLACK_KEY, ownerSlackId: "U03ANA" },
      title: "Fix login", mode: "bypassPermissions", metadata: {}, sdkSessionId: "sdk-1",
    },
  },
  unlinked: {
    eight: { key: SLACK_KEY, kind: "thread", channel: "C02GENERAL", threadTs: "1791000000.000100", teamId: "T01ACME", sessionId: SLACK_ID, origin: { type: "slack" }, owner: unlinked, title: "Fix login", mode: "plan" },
    nine: {
      sessionId: SLACK_ID, storage: { dir: "T01ACME-C02GENERAL-1791000000-000100", codexName: "07d1cd1ef3e4b4f556aa06ad" }, origin: { type: "slack" }, owner: unlinked9,
      delivery: { mode: "slack", team: "T01ACME", channel: "C02GENERAL", threadTs: "1791000000.000100", buttonAddress: SLACK_KEY, ownerSlackId: "U04BO" },
      title: "Fix login", mode: "plan",
    },
  },
  plain: {
    eight: { key: PLAIN_ID, kind: "api", sessionId: PLAIN_ID, origin: { type: "opc", client: "opc/0.1.0" }, owner: member, title: "Bump deps", mode: "bypassPermissions", model: "claude-opus-5-6", effort: "high", speed: "fast", harness: "claude", role: { name: "track", trackId: "tk_1" } },
    nine: { sessionId: PLAIN_ID, storage: { dir: "cs-8h3j6n2w7x4y9z5b", codexName: "94973c3b725c2d3bae3405f9" }, origin: { type: "opc", client: "opc/0.1.0" }, owner: member9, delivery: { mode: "plain" }, title: "Bump deps", mode: "bypassPermissions", model: "claude-opus-5-6", effort: "high", speed: "fast", harness: "claude", role: { name: "track", trackId: "tk_1" } },
  },
  child: {
    eight: { key: PLAIN_ID, kind: "api", sessionId: PLAIN_ID, origin: { type: "slack" }, owner: linked, title: "Child", mode: "bypassPermissions" },
    nine: { sessionId: PLAIN_ID, storage: { dir: "cs-8h3j6n2w7x4y9z5b", codexName: "94973c3b725c2d3bae3405f9" }, origin: { type: "slack" }, owner: linked9, delivery: { mode: "plain" }, title: "Child", mode: "bypassPermissions" },
  },
};

const actor = { id: "usr_cy", name: null, via: "app", client: null };
const secrets = [{ name: "NPM_TOKEN", value: "fixture", scope: "session" as const }];
const route = { mode: "profile" as const, profile: "openrouter", vars: { key: "fixture" }, key: "k1" };

export const toHost: { [T in ToHost]: Array<Pair<Extract<CalvinGatewayToHost, { t: T }>, Extract<GatewayToHost9, { t: T }>>> } = {
  welcome: [
    {
      eight: { t: "welcome", protocol: 8, credentials: { slackBotToken: "xoxb-fixture", slackBotUserId: "U0BOT", teamId: "T01ACME" }, people: [linked, unlinked], models: { claude: route }, wire: { key: "d2lyZQ" } },
      nine: { t: "welcome", protocol: 9, credentials: { slack: { botToken: "xoxb-fixture", botUserId: "U0BOT", teamId: "T01ACME" } }, people: [linked9, unlinked9], models: { claude: route }, wire: { key: "d2lyZQ" } },
    },
    // A pool computer, or an organization without Slack.
    { eight: { t: "welcome", protocol: 8, credentials: { slackBotToken: "", slackBotUserId: "" }, people: [] }, nine: { t: "welcome", protocol: 9, credentials: { slack: null }, people: [] } },
  ],
  people: [{ eight: { t: "people", people: [unlinked, member] }, nine: { t: "people", people: [unlinked9, member9] } }],
  credentials: [
    { eight: { t: "credentials", credentials: { slackBotToken: "xoxb-fixture", slackBotUserId: "U0BOT" }, models: { codex: { mode: "refuse", reason: "Connect ChatGPT." } } }, nine: { t: "credentials", credentials: { slack: { botToken: "xoxb-fixture", botUserId: "U0BOT" } }, models: { codex: { mode: "refuse", reason: "Connect ChatGPT." } } } },
  ],
  secrets: [{ eight: { t: "secrets", sessionKey: SLACK_KEY, secrets }, nine: { t: "secrets", sessionId: SLACK_ID, secrets } }],
  "connection-granted": [{ eight: { t: "connection-granted", sessionKey: SLACK_KEY, service: "linear" }, nine: { t: "connection-granted", sessionId: SLACK_ID, service: "linear" } }],
  model: [{ eight: { t: "model", sessionKey: SLACK_KEY, model: route }, nine: { t: "model", sessionId: SLACK_ID, model: route } }],
  start: [
    { eight: { t: "start", id: "r1", session: specs.plain.eight, role: { name: "track", trackId: "tk_1" }, epoch: 2, lastSeq: 14, secrets }, nine: { t: "start", id: "r1", session: specs.plain.nine, epoch: 2, lastSeq: 14, secrets } },
    { eight: { t: "start", id: "r2", session: specs.slack.eight, role: null, epoch: 1, lastSeq: 0 }, nine: { t: "start", id: "r2", session: specs.slack.nine, epoch: 1, lastSeq: 0 } },
  ],
  api: [
    {
      eight: { t: "api", id: "r3", sessionId: SLACK_ID, method: "turns.send", params: { sessionId: SLACK_ID, input: "hi" }, actor, member: "usr_cy", idempotencyKey: "tn_1", session: specs.slack.eight, epoch: 1, lastSeq: 3, secrets, model: route },
      nine: { t: "api", id: "r3", sessionId: SLACK_ID, method: "turns.send", params: { sessionId: SLACK_ID, input: "hi" }, actor, member: "usr_cy", idempotencyKey: "tn_1", session: specs.slack.nine, epoch: 1, lastSeq: 3, secrets, model: route },
    },
    // No spec: the host knows the session.
    { eight: { t: "api", id: "r4", sessionId: PLAIN_ID, method: "sessions.suspend", params: { sessionId: PLAIN_ID }, actor, member: "platform" }, nine: { t: "api", id: "r4", sessionId: PLAIN_ID, method: "sessions.suspend", params: { sessionId: PLAIN_ID }, actor, member: "platform" } },
  ],
};

const observed = { key: "k1", profile: "openrouter", status: 429, headers: { "retry-after": "5" } };

/** `nine` may say more than `eight` can: a report's `delivery` and `features`, a delta's `afterSeq`. The bridge drops them for storage that has no place for them yet. */
export const toGateway: { [T in ToGateway]: Array<Pair<Extract<CalvinHostToGateway, { t: T }>, Extract<HostToGateway9, { t: T }>>> } = {
  hello: [
    {
      eight: { t: "hello", protocol: 8, hostId: "h1", version: "abc", sessions: [{ key: SLACK_KEY, sessionId: SLACK_ID, status: "busy", subagents: 2 }, { key: PLAIN_ID, sessionId: PLAIN_ID, status: "idle" }], journals: [{ sessionId: SLACK_ID, epoch: 1, lastSeq: 9 }] },
      nine: { t: "hello", protocol: 9, hostId: "h1", version: "abc", sessions: [{ sessionId: SLACK_ID, status: "busy", subagents: 2, delivery: { mode: "slack", epoch: 1, through: 7 } }, { sessionId: PLAIN_ID, status: "idle" }], journals: [{ sessionId: SLACK_ID, epoch: 1, lastSeq: 9 }], features: [] },
    },
  ],
  session: [
    { eight: { t: "session", report: { key: SLACK_KEY, sessionId: SLACK_ID, status: "idle", sdkSessionId: "sdk-1", model: "claude-opus-5-6", speed: "fast", mode: "plan" } }, nine: { t: "session", report: { sessionId: SLACK_ID, status: "idle", sdkSessionId: "sdk-1", model: "claude-opus-5-6", speed: "fast", mode: "plan", delivery: { mode: "slack", epoch: 1, through: 9 } } } },
  ],
  token: [
    { eight: { t: "token", id: "r5", sessionKey: SLACK_KEY, kind: "opencomputer" }, nine: { t: "token", id: "r5", sessionId: SLACK_ID, kind: "opencomputer" } },
    // A shared helper: no session, before or after.
    { eight: { t: "token", id: "r6", repos: ["acme/web"] }, nine: { t: "token", id: "r6", repos: ["acme/web"] } },
    { eight: { t: "token", id: "r7", kind: "thread-history", history: "slack-u03ana/T01ACME-C02GENERAL-1791000000-000100/turns.json" }, nine: { t: "token", id: "r7", kind: "thread-history", history: "slack-u03ana/T01ACME-C02GENERAL-1791000000-000100/turns.json" } },
  ],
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
      eight: { t: "delta", sessionId: PLAIN_ID, epoch: 1, deltas: [{ type: "message.delta", sessionId: PLAIN_ID, turnId: "tn_1", data: { text: "Hel" }, offset: 0 }] },
      nine: { t: "delta", sessionId: PLAIN_ID, epoch: 1, deltas: [{ type: "message.delta", sessionId: PLAIN_ID, turnId: "tn_1", data: { text: "Hel" }, offset: 0, afterSeq: 4 }] },
    },
  ],
};
