// The routes of spec 37 served by the actors of tracks and threads: the session directory is Org's, the
// writes go through the session's inbox, and the log's reads go straight to its SessionLog, all as the
// caller's principal (spec 34.3).

import { logOf, orgOf } from "../../actors/addresses.js";
import type { CreateSession, MutationValues, OrgSettingsPatch, SessionRow } from "../../actors/org/contract.js";
import type { LogSummary, TurnStatus } from "../../api-objects/objects.js";
import type { Principal } from "../../auth/principal.js";
import { cursor } from "../../durable/cursor.js";
import { firstTurnId, isId, isSessionId, mintId } from "../../ids/session-ids.js";
import { slackChannelPost, slackPost, tellTrack } from "./agent-posts.js";
import { ciStatus } from "./ci-status.js";
import { endSessionDevices, startDevice, stopDevice, stopDeviceResult, stopSessionDevices, type DevicesEnv } from "./devices.js";
import { resultMerge, resultRevert, seedPull } from "./result-merge.js";
import { liveUpgrade } from "./live-upgrade.js";
import { logRefusalOf, refusalOf, strip, type LogRefused, type Reply } from "./reply.js";
import { asObject, bodyOf, intParam } from "./request-body.js";
import { delivered } from "./request-facts.js";
import { resultDiff, type ResultDiffEnv } from "./result-diff.js";
import { resultFile } from "./result-file.js";
import type { Route } from "./route-table.js";
import { entryId, sendEntry } from "./session-entry.js";
import { attachmentRoute, type AttachmentsEnv } from "./attachment-routes.js";
import { checkAttachments, createInput, listQuery, writeParams } from "./session-input.js";
import { patchSession } from "./session-patch.js";
import { anchorOf } from "./anchor.js";
import { botAsk } from "./bot-ask.js";
import { botRoute } from "./bot-routes.js";
import { scheduleRoute } from "./schedule-routes.js";
import { orgRoute } from "./work-routes.js";

/** Stops the devices of each thread a `work.done` marked Done, one after another. */
async function endDevicesOf(reply: Response, end: (sid: string) => Promise<void>): Promise<void> {
  const { value } = (await reply.json()) as { value?: MutationValues["work.done"] };
  for (const item of value?.items ?? []) if (item.result === "done") await end(item.sid);
}

const ID = /^[a-z]{2,4}_[0-9a-z]{4,40}$/;
const ASK_STATUSES = new Set(["open", "answered", "dismissed", "declined", "interrupted", "all"]);

const TRACE = /^[\x21-\x7e]{1,64}$/;
const ENTRY_KINDS = {
  "turns.send": "turn", "asks.answer": "answer", "asks.dismiss": "dismiss", "sessions.interrupt": "interrupt",
  "sessions.compact": "compact", "sessions.suspend": "suspend", "sessions.resume": "resume", "turns.cancel": "cancel", "subagents.stop": "stop",
} as const;

/** The session row with the log's newer summary laid over it (`GET /sessions/{id}`). */
function withSummary(session: SessionRow, summary: LogSummary | null): SessionRow {
  if (!summary || summary.lastSeq < session.lastSeq) return session;
  return {
    ...session,
    ...(summary.status && session.status !== "suspended" ? { status: summary.status } : {}),
    ...(summary.settings ? { settings: summary.settings } : {}),
    activeTurnId: summary.activeTurnId,
    queued: summary.queued,
    asks: summary.asks,
    subagents: summary.subagents,
    lastTurn: summary.lastTurn,
    lastText: summary.lastText,
    context: summary.context,
    lastSeq: summary.lastSeq,
    ...(summary.lastActiveAt ? { lastActiveAt: summary.lastActiveAt } : {}),
    syncedAt: summary.syncedAt,
  };
}

/** A route of spec 37 served by the actors, as the principal; `routeApi` checked its scope and Idempotency-Key. */
export async function actorRoute(request: Request, env: ResultDiffEnv & AttachmentsEnv & DevicesEnv, p: Principal, person: CreateSession["person"], route: Route, idem: string | undefined, out: Reply, waitUntil?: (promise: Promise<unknown>) => void, analyticsUserId?: string): Promise<Response> {
  const rawTrace = request.headers.get("x-oc-trace");
  const trace = rawTrace && TRACE.test(rawTrace) ? rawTrace : undefined;
  const query = new URL(request.url).searchParams;
  const org = () => orgOf(env, p.org);
  /**
   * A turn's attachments (work 126): named in Org before the accept (`attached`). A turn may name
   * ones another already did, so an accept that refuses leaves nothing to undo: they are sent again.
   */
  const reserve = async (sessionId: string, turnId: string, messageId: string | null, ids: string[]) => org().attachmentReserve(p, sessionId, turnId, messageId, ids);

  if (route.op === "list") {
    const q = listQuery(query);
    if ("error" in q) return out.error(400, "invalid_request", q.error, { field: q.field });
    const r = await org().listSessions(p, q);
    return r.ok ? out.send(200, strip(r)) : refusalOf(out, r);
  }

  if (route.op === "create") {
    const parsed = await bodyOf(request);
    if ("error" in parsed) return out.error(...parsed.error);
    const input = createInput(parsed.value);
    if ("error" in input) return out.error(...input.error);
    const create = input.value;
    if (create.role && p.kind !== "member") return out.error(403, "forbidden", "Only a member starts a session with a role.", { reason: "members_only" });
    // An Idempotency-Key without an id is hashed into the id, so a retry is the same create.
    // With attachments the id is made here: the reserve names the session and its first turn before Org holds them.
    const id = create.id ?? (idem ? await entryId("cs", 16, ["create", p.org, p.subject, idem]) : input.attachments ? mintId("cs") : undefined);
    const turnId = create.turnId ?? firstTurnId(id ?? "");
    let attachments: { id: string; name: string; mimetype: string; bytes: number }[] | undefined;
    if (input.attachments) {
      const reserved = await reserve(id!, turnId, null, input.attachments);
      if (!reserved.ok) return refusalOf(out, reserved);
      attachments = reserved.attachments;
    }
    const made = await org().createSession(p, {
      ...create,
      ...(id ? { id } : {}),
      ...(person ? { person } : {}),
      ...(trace ? { trace } : {}),
      ...(attachments ? { attachments } : {}),
      ...(analyticsUserId ? { analyticsUserId } : {}),
    });
    if (!made.ok) return refusalOf(out, made);
    const session = made.session;
    out.facts.sessionId = session.id;
    if (made.duplicate) out.facts.replayed = true;
    if (create.input === undefined) {
      return out.send(made.duplicate ? 200 : 201, { session, turn: null, delivery: null, duplicate: made.duplicate, seq: session.lastSeq });
    }
    // Org owed the first turn with the session, and sends it. One who may not act on the thread they started does not wait for it.
    const firstTurn = create.turnId ?? firstTurnId(session.id);
    if (made.acts === false) return out.send(202, { accepted: true, id: firstTurn, session });
    // Accepting it again (the same id and body, so a duplicate) waits for it.
    const sent = await sendEntry(env, p, session.id, { id: firstTurn, kind: "turn", body: { input: create.input, ifBusy: "queue", ...(attachments ? { attachments } : {}) } }, trace, out);
    if ("response" in sent) return sent.response;
    if ("waking" in sent) return out.send(202, { accepted: true, id: firstTurn, session });
    const result = (asObject(sent.delivered) ?? {}) as { turn?: unknown; delivery?: unknown; seq?: number; duplicate?: boolean };
    const duplicate = made.duplicate && result.duplicate !== false;
    return out.send(duplicate ? 200 : 201, { session, turn: result.turn ?? null, delivery: result.delivery ?? null, duplicate, seq: result.seq ?? session.lastSeq });
  }

  if (route.op.startsWith("bots.")) return botRoute(request, env, p, person, route, query, idem, trace, analyticsUserId, org, out);
  if (route.op.startsWith("schedules.")) return scheduleRoute(request, p, person, route, query, idem, trace, org, out);

  switch (route.op) {
    case "live":
      return liveUpgrade(request, env, p, out);
    case "work.tell":
      return tellTrack(request, env, p, idem, trace, org, out);
    case "work.device.start":
      return startDevice(request, env, p, out, waitUntil);
    case "work.device.stop":
      return stopDevice(env, p, route.sub!, query, out, waitUntil);
    case "work.device.stop_all":
      return stopSessionDevices(env, p, org, out, waitUntil);
    case "work.device.halt":
      if (!isId("res", route.sub!)) return out.error(404, "not_found", "No such result.");
      return stopDeviceResult(env, p, route.sub!, org, out, waitUntil);
    case "work.diff":
      return resultDiff(request, env, p, route.sub!, org, out);
    case "work.merge":
      return resultMerge({ request, env, p, person, resultId: route.sub!, idem, trace, org, out, waitUntil });
    case "work.revert":
      return resultRevert({ request, env, p, person, resultId: route.sub!, idem, trace, org, out, waitUntil });
    case "work.ask":
      return botAsk({ request, env, p, sid: route.sub!, from: { ...(idem ? { idem } : {}), ...(trace ? { trace } : {}), ...(anchorOf(request) ?? {}) }, org, out });
    case "work.file":
      return resultFile(request, env, p, route.sub!, org, out);
    case "slack.post":
      return slackPost(request, env, p, route.sub!, out);
    case "slack.post_channel":
      return slackChannelPost(request, env, p, route.sub!, out);
    case "settings.get":
      return out.send(200, { settings: await org().settings(p) });
    case "ci.get":
      return ciStatus(env, p, out);
    case "settings.patch": {
      const parsed = await bodyOf(request);
      if ("error" in parsed) return out.error(...parsed.error);
      const r = await org().setSettings(p, parsed.value as OrgSettingsPatch);
      return r.ok ? out.send(200, { settings: r.settings }) : refusalOf(out, r);
    }
  }
  if (!route.sessionId) {
    const response = await orgRoute(request, p, person, route, query, idem, trace, org, out);
    // A pull request just added is read from GitHub once (result-merge.ts), after the reply.
    if (route.name === "result.add" && response.ok && waitUntil) waitUntil(seedPull(env, p, route.args!.resultId!, org, out.requestId).catch(() => undefined));
    // A thread done or deleted: its devices stop (devices.ts), after the reply.
    if ((route.name === "thread.done" || route.name === "thread.delete") && response.ok && waitUntil) waitUntil(endSessionDevices(env, { org: p.org, sid: route.args!.sid! }, org, route.name));
    if (route.name === "work.done" && response.ok && waitUntil) waitUntil(endDevicesOf(response.clone(), (sid) => endSessionDevices(env, { org: p.org, sid }, org, "thread.done")).catch(() => undefined));
    return response;
  }

  const sessionId = route.sessionId;
  if (!isSessionId(sessionId)) return out.error(404, "session_not_found", "No such session.");
  if (route.sub !== undefined && !ID.test(route.sub)) {
    const what = route.op.split(".")[0]!.replace(/s$/, "");
    return out.error(404, `${what}_not_found`, `No such ${what}.`);
  }
  const minSeq = intParam(query, "minSeq", 0, Number.MAX_SAFE_INTEGER);
  if (minSeq === null) return out.error(400, "invalid_request", "minSeq must be a non-negative integer.", { field: "minSeq" });

  if (route.op === "get") {
    const [got, summary] = await Promise.all([
      org().getSession(p, sessionId),
      logOf(env, sessionId).summary(minSeq, p).catch(() => null),
    ]);
    if (!got.ok) return refusalOf(out, got);
    // With minSeq the log has not reached: 503 with retryAfterMs, as every read (spec 37.1).
    if (summary && !summary.ok && summary.error === "unavailable") return logRefusalOf(out, summary);
    return out.send(200, { session: withSummary(got.session, summary?.ok ? summary.summary : null) });
  }

  if (route.op === "patch") return patchSession(request, env, p, sessionId, idem, trace, org, out);
  if (route.op === "aside.set" || route.op === "aside.clear") {
    let aside: string | null = null;
    if (route.op === "aside.set") {
      const parsed = await bodyOf(request);
      if ("error" in parsed) return out.error(...parsed.error);
      const ref = asObject(parsed.value)?.ref;
      if (typeof ref !== "string" || !/^[\x21-\x7e]{1,255}$/.test(ref)) return out.error(400, "invalid_request", "ref is the id of what is set aside: 1 to 255 printable characters.", { field: "ref" });
      aside = ref;
    }
    const r = await org().patchSession(p, sessionId, { aside });
    return r.ok ? out.send(200, { session: r.session }) : refusalOf(out, r);
  }

  // Attachments (work 126): Org's rows and the object store.
  if (route.op.startsWith("attachments.")) return attachmentRoute(request, env, p, route, org, out);

  // Every write, through the session's inbox (spec 37.2, 40.2).
  if (route.op in ENTRY_KINDS) {
    const op = route.op as keyof typeof ENTRY_KINDS;
    const parsed = await bodyOf(request);
    if ("error" in parsed) return out.error(...parsed.error);
    const input = asObject(parsed.value);
    if (!input) return out.error(400, "invalid_request", "The body must be a JSON object.", { field: "" });
    const params = writeParams(route, input);
    if ("error" in params) return out.error(400, params.code ?? "invalid_request", params.error, { field: params.field });
    const { id: askedId, attachments: askedAttachments, ...body } = params.value;
    const kind = ENTRY_KINDS[op];
    const [prefix, length] = kind === "turn" ? ["tn", 12] as const : ["ie", 16] as const;
    const id = typeof askedId === "string" ? askedId : await entryId(prefix, length, idem ? [kind, p.org, p.subject, sessionId, idem] : undefined);
    // A turn's attachments: named in Org before the accept; what it carries replaces the ids.
    // A steer's message is its own (doc 126: `attachedTo` names the turn and the message): the entry's id names it.
    const ids = kind === "turn" ? checkAttachments(askedAttachments) : undefined;
    if (ids && "ids" in ids) {
      const reserved = await reserve(sessionId, id, body.ifBusy === "steer" ? id : null, ids.ids);
      if (!reserved.ok) return refusalOf(out, reserved);
      body.attachments = reserved.attachments;
    }
    const sent = await sendEntry(env, p, sessionId, { id, kind, body }, trace, out);
    if ("response" in sent) return sent.response;
    if ("waking" in sent) return out.send(202, { accepted: true, id });
    return out.send(200, sent.delivered);
  }

  // The session's reads: straight to its SessionLog as the principal, which checks access.
  const log = logOf(env, sessionId);
  const limit = (max: number) => intParam(query, "limit", 1, max);
  const pageCursor = query.get("cursor") ?? undefined;
  const answer = (r: { ok: true; [field: string]: unknown } | LogRefused, pick?: string) => (r.ok ? out.send(200, pick ? { [pick]: r[pick] } : strip(r)) : logRefusalOf(out, r));
  switch (route.op) {
    case "events.list": {
      const after = query.get("after") ?? undefined;
      // A cursor the module cannot read (a bare seq of the old API included) is reset with no cursor.
      if (after !== undefined && !cursor.read("e", after)) return out.error(409, "reset", "after is not a cursor of this session's events.", { cursor: null });
      const lim = limit(500);
      const tailTurns = intParam(query, "tailTurns", 1, 50);
      for (const [name, v] of [["limit", lim], ["tailTurns", tailTurns]] as const) {
        if (v === null) return out.error(400, "invalid_request", `${name} is out of range.`, { field: name });
      }
      if (tailTurns !== undefined && after !== undefined) return out.error(400, "invalid_request", "tailTurns cannot be sent with after.", { field: "tailTurns" });
      const types = query.get("types")?.split(",").filter(Boolean);
      const turnId = query.get("turnId") ?? undefined;
      // Inspect's (work 026, 6.4): one call's events, paging backward (a cursor or a bare seq), items unfolded.
      const callId = query.get("callId") ?? undefined;
      if (callId !== undefined && !/^[\x21-\x7e]{1,255}$/.test(callId)) return out.error(400, "invalid_request", "callId is 1 to 255 printable characters.", { field: "callId" });
      const beforeText = query.get("before") ?? undefined;
      let before: string | number | undefined;
      if (beforeText !== undefined) {
        if (after !== undefined || tailTurns !== undefined) return out.error(400, "invalid_request", "before cannot be sent with after or tailTurns.", { field: "before" });
        if (/^(0|[1-9]\d{0,15})$/.test(beforeText)) before = Number(beforeText);
        else if (cursor.read("e", beforeText)) before = beforeText;
        else return out.error(400, "invalid_request", "before is an events cursor or a seq.", { field: "before" });
      }
      const rawText = query.get("raw");
      if (rawText !== null && rawText !== "true" && rawText !== "false" && rawText !== "1" && rawText !== "0") return out.error(400, "invalid_request", "raw is true or false.", { field: "raw" });
      const raw = rawText === "true" || rawText === "1";
      const q = {
        ...(callId ? { callId } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(raw ? { raw } : {}),
        ...(after !== undefined ? { after } : {}),
        ...(typeof lim === "number" ? { limit: lim } : {}),
        ...(typeof tailTurns === "number" ? { tailTurns } : {}),
        ...(types?.length ? { types } : {}),
        ...(turnId ? { turnId } : {}),
        ...(minSeq !== undefined ? { minSeq } : {}),
      };
      const r = await log.events(q, p);
      if (r.ok) delivered(out.facts, r.events);
      return answer(r);
    }
    case "usage.get":
      return answer(await log.usage(minSeq, p));
    case "turns.list": {
      const lim = limit(100);
      if (lim === null) return out.error(400, "invalid_request", "limit is 1 to 100.", { field: "limit" });
      const status = query.get("status")?.split(",").filter(Boolean);
      return answer(await log.turns({ ...(lim !== undefined ? { limit: lim } : {}), ...(pageCursor ? { cursor: pageCursor } : {}), ...(status ? { status: status as TurnStatus[] } : {}), ...(minSeq !== undefined ? { minSeq } : {}) }, p));
    }
    case "turns.get":
      return answer(await log.turn(route.sub!, { ...(minSeq !== undefined ? { minSeq } : {}) }, p), "turn");
    case "asks.list": {
      const lim = limit(100);
      if (lim === null) return out.error(400, "invalid_request", "limit is 1 to 100.", { field: "limit" });
      const status = query.get("status") ?? "open";
      if (!ASK_STATUSES.has(status)) return out.error(400, "invalid_request", "status is open, answered, dismissed, declined, interrupted or all.", { field: "status" });
      return answer(await log.asks({ status, ...(lim !== undefined ? { limit: lim } : {}), ...(pageCursor ? { cursor: pageCursor } : {}), ...(minSeq !== undefined ? { minSeq } : {}) }, p));
    }
    case "asks.get":
      return answer(await log.ask(route.sub!, minSeq, p), "ask");
    case "subagents.list": {
      const lim = limit(100);
      if (lim === null) return out.error(400, "invalid_request", "limit is 1 to 100.", { field: "limit" });
      const status = query.get("status") ?? "running";
      if (status !== "running" && status !== "all") return out.error(400, "invalid_request", "status is running or all.", { field: "status" });
      return answer(await log.subagents({ status, ...(lim !== undefined ? { limit: lim } : {}), ...(pageCursor ? { cursor: pageCursor } : {}), ...(minSeq !== undefined ? { minSeq } : {}) }, p));
    }
    case "subagents.get":
      return answer(await log.subagent(route.sub!, minSeq, p), "subagent");
    default:
      return out.error(404, "not_found", "No such route.");
  }
}
