// Host protocol 9 at the socket (design 029, W1): the Computer keeps speaking frames.ts's 6 to 8 inside, and this turns
// a frame into 9 as it goes out to a host that speaks it, and back as one comes in. A host at 6 to 8 passes untouched.
//
// Invariants:
// - Sessions are found by this computer's own rows, never by parsing or making an id: a Slack thread's id need not be
//   today's hash of its key.
// - What cannot be said truly in 9 is refused with its reason, never sent partly or with a guess in it.
// - A request naming a session this computer does not know is answered with an error. It never becomes one with no session.
// - Synchronous: it adds no wait to a socket's path.
//
// It goes when CALVIN_PROTOCOL_MIN is 9 and the Computer itself speaks sessions.

import { UNCHANGED_TO_GATEWAY, UNCHANGED_TO_HOST, type GatewayToHost9, type HostToGateway9, type ModelRoute9, type ModelRoutes9 } from "../../../../../computer/contracts/host/frames.js";
import { requestHash } from "../../../../../computer/contracts/host/request.js";
import type { ApiInput9 } from "../../../../../computer/contracts/host/input.js";
import { subjectRefusal } from "../../../../../computer/contracts/host/subject.js";
import type { Home9, HostCredentials9, SessionReport9, SessionSpec9 } from "../../../../../computer/contracts/host/shapes.js";
import type { CalvinGatewayToHost, CalvinHostToGateway, CalvinApiSurface } from "../../host-protocol/frames.js";
import type { ModelRoute } from "../../host-protocol/model.js";
import type { PublishedBot } from "../../host-protocol/workspace.js";
import type { CalvinPerson } from "../../host-protocol/person.js";
import type { CalvinHarness, CalvinRoleSpec, CalvinSessionReport, CalvinSessionSpec } from "../../host-protocol/session.js";
import { parseSessionKey } from "../../host-protocol/session-key.js";
import { NO_MODEL_CREDENTIAL } from "./held-for-org/model-access/model-key.js";
import { slackForm, slackTurnOf, typedForm, withoutNames } from "../../slack-api/turn-input.js";
import type { ApiRow } from "./session-drain.js";

/** What the bridge reads of a session's row. */
export type BridgeRow = Pick<ApiRow, "key" | "sessionId" | "teamId" | "channelId" | "threadTs" | "ownerId" | "ownerUserId" | "surfaces" | "storageDir" | "codexName" | "runnerFeatures">;
export interface BridgeRows {
  byId(sessionId: string): BridgeRow | undefined;
  byKey(key: string): BridgeRow | undefined;
}

type Refused = { refused: string };
export type Encoded = { frame: GatewayToHost9 } | Refused;
/** `answer`: what the host hears instead, its request refused. */
export type Decoded = { frame: CalvinHostToGateway } | { cleanup: PreviewCleanup } | (Refused & { answer?: CalvinGatewayToHost });
type PreviewCleanup = Extract<HostToGateway9, { t: "preview-cleanup" }>;
type ToHost<T extends CalvinGatewayToHost["t"]> = Extract<CalvinGatewayToHost, { t: T }>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const includes = (list: readonly string[], value: string) => list.includes(value);

// ---------------------------------------------------------------- gateway → host

/** `hostFeatures`: the host's own, which are those of a runner it would start. */
export function encode(frame: CalvinGatewayToHost, rows: BridgeRows, hostFeatures: readonly string[] = []): Encoded {
  switch (frame.t) {
    case "welcome": {
      const { credentials, people, models, protocol: _, ...rest } = frame;
      return { frame: { ...rest, protocol: 9, credentials: credentials9(credentials), people: homes(people), models: routes(models) } };
    }
    case "credentials":
      return { frame: { t: "credentials", credentials: credentials9(frame.credentials), models: routes(frame.models) } };
    case "people":
      return { frame: { t: "people", people: homes(frame.people) } };
    case "secrets":
      return named(rows, frame.sessionKey, (sessionId) => ({ t: "secrets", sessionId, secrets: frame.secrets, ...(frame.secretsRev === undefined ? {} : { secretsRev: frame.secretsRev }) }));
    case "connection-granted":
      return named(rows, frame.sessionKey, (sessionId) => ({ t: "connection-granted", sessionId, service: frame.service }));
    case "model":
      return named(rows, frame.sessionKey, (sessionId) => ({ t: "model", sessionId, model: route(frame.model) }));
    case "start":
      return start(frame, rows);
    case "api":
      return api(frame, rows, hostFeatures);
    case "probe":
      return { refused: "9 has no probe" };
    default:
      return includes(UNCHANGED_TO_HOST, frame.t) ? { frame } : { refused: `9 has no ${(frame as { t: string }).t}` };
  }
}

function named(rows: BridgeRows, key: string, frame: (sessionId: string) => GatewayToHost9): Encoded {
  const row = rows.byKey(key);
  return row ? { frame: frame(row.sessionId) } : { refused: "no session has this key" };
}

function start(frame: ToHost<"start">, rows: BridgeRows): Encoded {
  const { session, role, credentials: _, model, ...rest } = frame;
  // The role is the spec's alone in 9: a frame that says two is one of them wrong, and which tools a session gets hangs on it.
  if (role !== undefined && !sameRole(role, session.role)) return { refused: "the frame and its spec name different roles" };
  const spec = session9(session, rows.byKey(session.key));
  if ("refused" in spec) return spec;
  return { frame: { ...rest, session: spec, ...(model ? { model: route(model) } : {}) } };
}

/**
 * Why a frame's session cannot go to a host with these features (none below 9): it runs as a published bot, and an older
 * host would ignore that and run it as a person. Undefined: it can. Asked of every frame, whichever protocol it goes in.
 */
export function botRefusal(frame: CalvinGatewayToHost, hostFeatures: readonly string[]): string | undefined {
  if (frame.t !== "start" && frame.t !== "api") return undefined;
  const { session, bot } = frame;
  if (!session) return bot && "a bot named without its session";
  return subjectBlocked(session, bot, hostFeatures);
}

/** The same, asked by the drain before it makes a frame: refused there, the message waits and no machine is woken for it. */
export function subjectBlocked({ owner }: Pick<CalvinSessionSpec, "owner">, bot: PublishedBot | undefined, hostFeatures: readonly string[]): string | undefined {
  return subjectRefusal({ id: owner.userId, dir: owner.dir }, bot) ?? (bot && !hostFeatures.includes("published-bots") ? "this host runs no published bot" : undefined);
}

/** A frame for a host below 9: a Slack message or press without what its runner does not know, and would refuse the message for. */
export function asSlackHasIt(frame: CalvinGatewayToHost): CalvinGatewayToHost {
  if (frame.t !== "api" || !isObject(frame.params)) return frame;
  const { filePasses: _, ...rest } = frame;
  return { ...rest, params: withoutNames(frame.params) };
}

function api(frame: ToHost<"api">, rows: BridgeRows, hostFeatures: readonly string[]): Encoded {
  const { session, credentials: _, surfaces: _set, model, params, filePasses, ...rest } = frame;
  const row = rows.byId(frame.sessionId);
  if (!row) return { refused: "no session has this id" };
  if (isObject(params) && params.sessionId !== undefined && params.sessionId !== frame.sessionId) return { refused: "the params name another session" };
  const spec = session && session9(session, row);
  if (spec && "refused" in spec) return spec;
  if (spec && spec.sessionId !== frame.sessionId) return { refused: "the spec names another session" };
  // `slack` in params is what any caller could have written: it goes, and what the gateway vouches for of it is `input`.
  const { slack, ...plain } = isObject(params) ? params : { slack: undefined };
  const input = frame.actor.via === "slack" && spec?.delivery.mode === "slack" ? slackInput(slack, plain, frame.actor.id, row, hostFeatures, filePasses) : undefined;
  return {
    frame: { ...rest, params: isObject(params) ? plain : params, ...(input ? { input } : {}), ...(spec ? { session: spec } : {}), ...(model ? { model: route(model) } : {}) },
  };
}

/**
 * The Slack message or press of an input, with whether its sender has the owner's rights. It goes typed to a runner that
 * takes it so: the one there is by its own report, and one still to start by its host's.
 */
function slackInput(slack: unknown, params: Record<string, unknown>, actorId: string, row: BridgeRow, hostFeatures: readonly string[], passes?: Record<string, string>): ApiInput9 | undefined {
  if (!isObject(slack) || typeof slack.userId !== "string" || !slack.userId) return undefined;
  const authority = slack.userId === row.ownerId || (row.ownerUserId && actorId === row.ownerUserId) ? "owner" : "driver";
  const typed = (row.runnerFeatures === null ? hostFeatures : (JSON.parse(row.runnerFeatures) as string[])).includes("typed-input");
  if (typeof slack.value === "string") {
    const { userId, value, name } = slack;
    if (!typed || typeof params.askId !== "string") return { authority, as: "slack-press", press: { userId, value } };
    return { authority, as: "typed", input: { kind: "answer", askId: params.askId, value, sender: { id: userId, ...(typeof name === "string" ? { name } : {}) } } };
  }
  const turn = slackTurnOf({ slack });
  if (!turn) return undefined;
  const input = typed && typeof params.input === "string" ? typedForm(params.input, turn) : undefined;
  return input ? { authority, as: "typed", input, requestHash: requestHash("turns.send", params, slackForm(turn)) } : { authority, as: "slack-turn", turn: slackForm(turn), ...(passes ? { passes } : {}) };
}

/** Why a session cannot be delivered to a host at 9, before anything is sent. Undefined: it can. */
export function deliveryRefusal(spec: SessionAddress, row: AddressRow | undefined): string | undefined {
  const at = addressed(spec, row);
  return "refused" in at ? at.refused : undefined;
}

/** What a spec says of which session it is and where it writes. */
export type SessionAddress = Pick<CalvinSessionSpec, "key" | "sessionId" | "kind" | "channel" | "threadTs" | "teamId">;
type AddressRow = Pick<BridgeRow, "key" | "sessionId" | "teamId" | "storageDir" | "codexName">;

/** The names of a session's files and, for a Slack one, its thread: all of a spec that a row can leave unsayable. */
function addressed<Row extends AddressRow>(
  { key, kind, channel, threadTs, teamId, sessionId }: SessionAddress,
  row: Row | undefined,
): { row: Row; storage: SessionSpec9["storage"]; thread?: { team: string; channel: string; threadTs: string } } | Refused {
  if (!row || row.key !== key || row.sessionId !== sessionId) return { refused: "the spec is not of a session here" };
  // Never made here: a guess that is not the name its files have would start it in an empty workspace.
  if (!row.storageDir || !row.codexName) return { refused: "its files have no stored names" };
  const storage = { dir: row.storageDir, codexName: row.codexName };
  if (kind === "api") return { row, storage };
  if (!channel || !threadTs) return { refused: "a Slack session with no thread" };
  // The workspace is the row's, or its key's when the key is this very thread's address. Never the one installed now, which may be another.
  const address = parseSessionKey(key);
  const keyed = address && address.channelId === channel && address.threadTs === threadTs ? address.teamId : undefined;
  const team = teamId || row.teamId || keyed;
  if (!team) return { refused: "its Slack workspace is not known" };
  if (keyed && keyed !== team) return { refused: "its row and its key name different Slack workspaces" };
  return { row, storage, thread: { team, channel, threadTs } };
}

function session9(spec: CalvinSessionSpec, found: BridgeRow | undefined): SessionSpec9 | Refused {
  const at = addressed(spec, found);
  if ("refused" in at) return at;
  const { row } = at;
  const { key, kind: _kind, channel: _channel, threadTs: _threadTs, teamId, sessionId: _id, owner, origin, role, forkPath: _, ...rest } = spec;
  let delivery: SessionSpec9["delivery"] = { mode: "plain", generation: 0 };
  let from: SessionSpec9["origin"]["slack"];
  if (at.thread) {
    const { team, channel, threadTs } = at.thread;
    const surfaceId = surfaceOf(row, team, channel, threadTs);
    delivery = {
      mode: "slack",
      generation: 0,
      ...(surfaceId ? { surfaceId } : {}),
      team,
      channel,
      threadTs,
      buttonAddress: key,
      ...(owner.slackUserId ? { ownerSlackId: owner.slackUserId } : {}),
    };
    from = { teamId: team, channelId: channel, channelName: null, threadTs, url: null };
  }
  const ownerTeam = delivery.mode === "slack" ? delivery.team : teamId || row.teamId || undefined;
  return {
    ...rest,
    sessionId: row.sessionId,
    storage: at.storage,
    owner: { ...home(owner), id: owner.userId || (owner.slackUserId && ownerTeam ? `slack:${ownerTeam}:${owner.slackUserId}` : null) },
    origin: { type: origin?.type ?? "slack", ...(origin?.client ? { client: origin.client } : {}), ...(from ? { slack: from } : {}) },
    delivery,
    ...(role ? { role } : {}),
  };
}

function surfaceOf(row: BridgeRow, team: string, channel: string, ts: string): string | undefined {
  const surfaces = row.surfaces ? (JSON.parse(row.surfaces) as CalvinApiSurface[]) : [];
  return surfaces.find(({ link }) => link?.slack?.team === team && link.slack.channel === channel && link.slack.ts === ts)?.id;
}

function sameRole(a: CalvinRoleSpec | null, b: CalvinRoleSpec | null | undefined): boolean {
  const track = (role: CalvinRoleSpec | null | undefined) => (role?.name === "track" ? role.trackId : undefined);
  return a?.name === b?.name && track(a) === track(b);
}

function home({ slackUserId: _, userId: _id, ...rest }: CalvinPerson): Home9 {
  return rest;
}

/** One home for a folder. Two that differ would have the host sign one person's commits as another: neither is sent, and the host keeps what it has. */
function homes(people: CalvinPerson[]): Home9[] {
  const byDir = new Map<string, Home9 | null>();
  for (const person of people) {
    const next = home(person);
    const have = byDir.get(next.dir);
    if (have === undefined) byDir.set(next.dir, next);
    else if (have && !sameHome(have, next)) {
      byDir.set(next.dir, null);
      console.warn(JSON.stringify({ level: "warn", event: "computer.person_conflict", dir: next.dir }));
    }
  }
  return [...byDir.values()].filter((person): person is Home9 => person !== null);
}

const sameHome = (a: Home9, b: Home9) => a.name === b.name && a.email === b.email && a.gitName === b.gitName && a.gitEmail === b.gitEmail;

function credentials9({ slackBotToken, slackBotUserId, teamId }: ToHost<"credentials">["credentials"]): HostCredentials9 {
  return { slack: slackBotToken ? { botToken: slackBotToken, botUserId: slackBotUserId, ...(teamId ? { teamId } : {}) } : null };
}

/** `managed` here means a session with no route of its own (host-protocol/model.ts): its harness's. */
function route(model: ModelRoute): ModelRoute9 {
  if (model.mode === "managed") return { mode: "default" };
  if (model.mode === "refuse") return model;
  if (model.mode === "subscription") return { mode: "refuse", reason: NO_MODEL_CREDENTIAL };
  const { owner: _, ...profile } = model;
  return profile;
}

function routes(models: Partial<Record<CalvinHarness, ModelRoute>> | undefined): ModelRoutes9 {
  const of = (harness: CalvinHarness) => {
    const said = models?.[harness] && route(models[harness]);
    return said && said.mode !== "default" ? said : { mode: "refuse" as const, reason: NO_MODEL_CREDENTIAL };
  };
  return { claude: of("claude"), codex: of("codex") };
}

// ---------------------------------------------------------------- host → gateway

const UNKNOWN_SESSION = "This computer does not know that session.";

/** A frame of a host at 9, in the shape the Computer reads. `raw` is only known to be an object with a `t`. */
export function decode(raw: { t: string }, rows: BridgeRows): Decoded {
  const frame = raw as HostToGateway9;
  switch (frame.t) {
    case "hello": {
      const sessions = (Array.isArray(frame.sessions) ? frame.sessions : []).flatMap((report) => report8(report, rows) ?? []);
      return { frame: { ...frame, sessions } };
    }
    case "session": {
      const report = report8(frame.report, rows);
      return report ? { frame: { t: "session", report } } : { refused: UNKNOWN_SESSION };
    }
    case "token": {
      const { sessionId, ...rest } = frame;
      if (sessionId === undefined) return { frame: rest };
      const row = rows.byId(sessionId);
      return row ? { frame: { ...rest, sessionKey: row.key } } : { refused: UNKNOWN_SESSION, answer: { t: "token", id: frame.id, error: UNKNOWN_SESSION } };
    }
    case "checked-out":
      return rows.byId(frame.sessionId) ? { frame } : { refused: UNKNOWN_SESSION };
    case "preview":
    case "unpreview":
    case "secret-request":
    case "connection-request": {
      const { sessionId, ...rest } = frame;
      const row = rows.byId(sessionId);
      if (row) return { frame: { ...rest, from: row.key } as CalvinHostToGateway };
      const t = frame.t === "secret-request" ? "secret-asked" : frame.t === "connection-request" ? "connection-asked" : "previewed";
      return { refused: UNKNOWN_SESSION, answer: { t, id: frame.id, error: UNKNOWN_SESSION } };
    }
    case "preview-cleanup":
      return { cleanup: frame };
    case "out-of-credits":
    case "model-bound":
    case "model-observed":
    case "model-denied": {
      const { sessionId, ...rest } = frame;
      const row = rows.byId(sessionId);
      return row ? { frame: { ...rest, sessionKey: row.key } as CalvinHostToGateway } : { refused: UNKNOWN_SESSION };
    }
    case "journal":
      return namesOne(frame.sessionId, frame.events) ? { frame } : { refused: "an event names another session" };
    case "delta":
      if (!namesOne(frame.sessionId, frame.deltas)) return { refused: "a delta names another session" };
      // `afterSeq` stays on: the thread writer reads it, and it is taken off where Live is told (session-drain.ts).
      return { frame };
    default:
      return includes(UNCHANGED_TO_GATEWAY, frame.t) ? { frame: frame as CalvinHostToGateway } : { refused: "not a frame this gateway takes at 9" };
  }
}

function namesOne(sessionId: string, items: Array<{ sessionId?: string }>): boolean {
  return Array.isArray(items) && items.every((item) => isObject(item) && (item.sessionId === undefined || item.sessionId === sessionId));
}

/** What the report says beyond today's fields stays on it. */
function report8(report: SessionReport9, rows: BridgeRows): CalvinSessionReport | undefined {
  const row = isObject(report) && typeof report.sessionId === "string" ? rows.byId(report.sessionId) : undefined;
  if (row) return { ...report, key: row.key } as CalvinSessionReport;
  console.warn(JSON.stringify({ level: "warn", event: "computer.report_unknown_session", sessionId: isObject(report) ? report.sessionId : undefined }));
  return undefined;
}
