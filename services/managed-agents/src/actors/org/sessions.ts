// Org's directory (spec 36.1, 37.2, 40.1): the only creator of a session, and the session API's
// get, patch and list over Org's rows. Pure functions over `Sql`; a refusal is a value.

import type { Origin, SessionAccess, SessionSurface } from "../../api-objects/objects.js";
import { isId, isSessionId, mintId } from "../../ids/session-ids.js";
import type { Access } from "../../auth/principal.js";
import type { CreateSession, ListQuery, OrgCiSettings, OrgMachinesSettings, OrgSettings, OrgSettingsPatch, SessionPage, SessionPatch, SessionRow, SlackAccessDefault } from "./contract.js";
import type { Reply, Refusal } from "../../durable/rpc-reply.js";
import { cursor } from "../../durable/cursor.js";
import { apiVia, byOf, CLOSED_WORDS, mayWrite, type Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { runMutation, type MutationOutcome } from "./mutations/run.js";
import { fullName, storedRepository } from "./repository.js";
import { FEED_TABLES, type FeedTable } from "./schema.js";
import { accessOf } from "./access.js";
import { slackFilesSetting } from "./attachments.js";
import { applyCiPatch, checkCiPatch, ciSettings } from "./ci-settings.js";
import { applyMachinesPatch, checkMachinesPatch, machinesSettings } from "./machines.js";
import { recheckSources } from "./actor.js";
import { accessRows, audienceOf } from "./audience.js";
import { closedOf, memberMoved } from "./bot-state.js";
import { sessionRow } from "./feed-rows.js";
import { AGENT_THREADS_MAX } from "./limits.js";
import { agentsOf, conversationsOf, isSelf, ofSeveral, ofSpeaker, selfOf } from "./conversations.js";
import { parse } from "./parse-json.js";
import { startRefusal } from "./placement.js";
import { isConversation, readSession, threadOfTrack, type SessionRec } from "./records.js";
import { crockfordNow } from "../../ids/slack-ids.js";
import { emptySummary } from "./summary.js";
import { titleFrom } from "./title.js";
import { transact, type NewSession, type Tx } from "./tx.js";
import { startThread } from "./start-thread.js";
import { connect, surfacesOf } from "./surfaces.js";
import { toldTo } from "./needs.js";
import type { SurfaceSpec } from "../../ids/surface-ids.js";
import { holdsSession, isMember, memberSees, ownsSession, reach, seesSession, visible } from "./who-may.js";

export const refusal = (code: string, status: number, message?: string, more: Record<string, unknown> = {}): Refusal => ({ ...more, ok: false, code, status, ...(message ? { message } : {}) });
const notFound = (): Refusal => refusal("session_not_found", 404, "No such session.");

/**
 * The API's `Session` of a stored row: the feed's row less what only the feed carries (`checkAt` is for the page), its thread as `parent` and
 * the schedule's run it is as `run`; with `p`, whether it may change `access`. `parentSession` stays, for a runner
 * that reads it.
 */
export function apiSession(sql: Sql, s: SessionRec, p?: Principal): SessionRow {
  const { kind: _kind, version: _version, audience: _audience, checkAt: _checkAt, runOf, ...row } = sessionRow(sql, p ? toldTo(sql, p, s) : s);
  const session = { ...row, parent: s.parent_session, run: runOf };
  return (p ? { ...session, canManageAccess: managesAccess(sql, p, s) } : session) as unknown as SessionRow;
}

/** Keep `meta.org` and `meta.admins` as last seen (spec 36.1). */
export function seen(sql: Sql, p: Principal): void {
  const meta = sql.exec<{ org: string | null; admins: string }>("SELECT org, admins FROM meta WHERE k = 1")[0]!;
  if (meta.org === null && p.org) sql.exec("UPDATE meta SET org = ? WHERE k = 1", p.org);
  // A Slack principal never says whether its member is an admin: it neither makes nor unmakes one.
  if (p.kind !== "member" || !p.subject.startsWith("usr_") || p.via === "slack") return;
  // Back in the organization: what they own may run again (schedule-turns.ts).
  if (sql.exec("DELETE FROM departed WHERE member = ? RETURNING member", p.subject).length > 0) transact(sql, Date.now(), (tx) => memberMoved(tx, p.subject));
  const admins = parse<string[]>(meta.admins, []);
  if (p.admin === admins.includes(p.subject)) return;
  const next = p.admin ? [...admins, p.subject] : admins.filter((a) => a !== p.subject);
  sql.exec("UPDATE meta SET admins = ? WHERE k = 1", JSON.stringify(next));
}

export const adminsOf = (sql: Sql): string[] => parse<string[]>(sql.exec<{ admins: string }>("SELECT admins FROM meta WHERE k = 1")[0]!.admins, []);

// ------------------------------------------------------------------ access (spec 36.2)

export const ACCESS_PEOPLE_MAX = 50;
export const MEMBER_ID = /^usr_[0-9a-z]{1,64}$/;
const MODES: SessionAccess["mode"][] = ["owner", "org", "people"];

/**
 * Whether `p` may change a session's access (`canManageAccess`): its owner only, owner first (spec 36.1). Not a
 * person it is shared with, not an admin; never a Slack session's, nor a bot's, its conversation's or a
 * thread's beneath a published one (bot-state.ts).
 */
export function managesAccess(sql: Sql, p: Principal, s: SessionRec): boolean {
  if (isSelf(s) || isConversation(sql, s) || s.subject !== null) return false;
  if (parse<Origin>(s.origin, { type: "api", client: null, slack: null }).type === "slack") return false;
  return ownsSession(p, s);
}

/** Someone who uses the session asked for what only its owner may do (spec 36.1). */
const ownerOnly = (message: string): Refusal => refusal("forbidden", 403, message, { reason: "owner_only" });

/** `access` of a create or patch, checked; `people` as member ids or emails (the Durable Object turned WorkOS ids into member ids). */
export function parseAccess(sql: Sql, value: unknown): SessionAccess | Refusal {
  const bad = (field: string, message: string, more: Record<string, unknown> = {}) => refusal("invalid_request", 400, message, { field, ...more });
  if (!value || typeof value !== "object" || Array.isArray(value)) return bad("access", "access must be an object: { mode, people? }.");
  const input = value as Record<string, unknown>;
  for (const k of Object.keys(input)) if (k !== "mode" && k !== "people") return bad(`access.${k}`, `Unknown field access.${k}.`);
  const mode = input.mode as SessionAccess["mode"];
  if (!MODES.includes(mode)) return bad("access.mode", "access.mode is owner, org or people.");
  const given = input.people ?? [];
  if (!Array.isArray(given) || given.some((e) => typeof e !== "string" || e.length < 1 || e.length > 320)) return bad("access.people", "access.people is a list of member ids or emails.");
  if (mode !== "people" && given.length) return bad("access.people", "access.people is only for mode people.");
  if (given.length > ACCESS_PEOPLE_MAX) return bad("access.people", `At most ${ACCESS_PEOPLE_MAX} people.`);
  const people: string[] = [];
  for (const entry of given as string[]) {
    // An email names the member who owns a session with it; a member id is taken as given: one who is no member has no way in.
    const id = MEMBER_ID.test(entry)
      ? entry
      : entry.includes("@")
        ? sql.exec<{ owner: string }>("SELECT owner FROM session WHERE lower(owner_email) = ? AND owner LIKE 'usr\\_%' ESCAPE '\\' ORDER BY created_at DESC LIMIT 1", entry.toLowerCase())[0]?.owner
        : undefined;
    if (!id) return bad("access.people", `${entry} is not a member of this organization (or has never started a session).`, { reason: "unknown_member" });
    people.push(id);
  }
  return { mode, people: [...new Set(people)].sort() };
}

/** `s` is shared as `as` is: the conversation that stayed beneath a thread while it was no bot (conversations.ts `follow`). */
export function shareAs(tx: Tx, s: SessionRec, as: SessionRec): void {
  setRows(tx, s, { audience: as.audience, writers: as.writers });
}

/** One session's access: its `writers`, and when the audience changes, its rows under the new one with `gone` to the old (spec 18.7). */
function setAccessOf(tx: Tx, s: SessionRec, wanted: SessionAccess): void {
  const rows = accessRows(s.owner, { mode: wanted.mode, people: wanted.people.filter((m) => m !== s.owner) });
  setRows(tx, s, { audience: rows.audience, writers: JSON.stringify(rows.writers) });
}

/** The same for the rows as stored: the audience, and `writers` as its JSON, exactly. */
export function setRows(tx: Tx, s: SessionRec, rows: { audience: string; writers: string }): void {
  tx.sql.exec("UPDATE session SET writers = ? WHERE id = ?", rows.writers, s.id);
  tx.stamp("session", s.id);
  if (rows.audience !== s.audience) {
    const moves: [FeedTable, string][] = [["session", "id"], ["result", "session_id"], ["op", "session_id"], ["proposal", "target"], ["need", "session_id"], ["note", "session_id"], ["highlight", "session_id"], ["arrangement", "session_id"], ["schedule", "session_id"]];
    for (const [table, column] of moves) {
      const keys = FEED_TABLES[table] as readonly string[];
      const key = keys[keys.length - 1]!;
      // What the person sent elsewhere names other threads: it stays theirs alone.
      const own = table === "op" ? " AND name <> 'route'" : "";
      const moved = tx.sql.exec<{ id: string }>(`UPDATE ${table} SET audience = ?, version = ? WHERE ${column} = ? AND audience = ?${own} RETURNING ${key} AS id`, rows.audience, tx.version(), s.id, s.audience);
      for (const row of moved) tx.gone(table, row.id, [s.audience]);
    }
    tx.sql.exec("UPDATE occurrence SET audience = ? WHERE session_id = ? AND audience = ?", rows.audience, s.id, s.audience);
  }
  recheckSources(tx, s.id);
  tx.sendAccess(s.id);
}

const DEFAULTS: Pick<OrgSettings, "apiAccessDefault"> = { apiAccessDefault: "owner" };

/** The organization's settings for the session API; any member reads them. */
export function settings(sql: Sql): OrgSettings {
  const row = sql.exec<{ api_access_default: string | null }>("SELECT api_access_default FROM meta WHERE k = 1")[0]!;
  return { apiAccessDefault: row.api_access_default === "org" ? "org" : DEFAULTS.apiAccessDefault, slackFiles: slackFilesSetting(sql), ci: ciSettings(sql), machines: machinesSettings(sql) };
}

export function slackAccessDefault(sql: Sql): SlackAccessDefault {
  return sql.exec<{ v: string | null }>("SELECT slack_access_default AS v FROM meta WHERE k = 1")[0]!.v === "owner" ? "owner" : "open";
}

/** `!access default open|owner` in Slack: admins only, as Org knows them (a Slack principal is never `admin` itself). */
export function setSlackAccessDefault(sql: Sql, p: Principal, value: SlackAccessDefault): Reply<{ value: SlackAccessDefault }> {
  if (!(isMember(p) && (p.admin || adminsOf(sql).includes(p.subject)))) return refusal("admin_required", 403, "Only an organization admin can change the default.");
  if (value !== "open" && value !== "owner") return refusal("invalid_request", 400, "The default is open or owner.", { field: "value" });
  sql.exec("UPDATE meta SET slack_access_default = ? WHERE k = 1", value);
  return { ok: true, value };
}

/** The one-time carry-over of the defaults the Computer held: each only where Org has none yet. */
export function carryAccessDefaults(sql: Sql, carry: { accessDefault: string | null; apiAccessDefault: string | null }): void {
  if (carry.accessDefault === "open" || carry.accessDefault === "owner") sql.exec("UPDATE meta SET slack_access_default = ? WHERE k = 1 AND slack_access_default IS NULL", carry.accessDefault);
  if (carry.apiAccessDefault === "owner" || carry.apiAccessDefault === "org") sql.exec("UPDATE meta SET api_access_default = ? WHERE k = 1 AND api_access_default IS NULL", carry.apiAccessDefault);
}

export function setSettings(sql: Sql, p: Principal, patch: OrgSettingsPatch): Reply<{ settings: OrgSettings }> {
  if (!(isMember(p) && p.admin)) return refusal("admin_required", 403, "Only an organization admin can change these settings.");
  const fields = patch && typeof patch === "object" && !Array.isArray(patch) ? Object.keys(patch) : null;
  if (!fields?.length) return refusal("invalid_request", 400, "The body names nothing to change.", { field: "" });
  for (const field of fields) if (field !== "apiAccessDefault" && field !== "slackFiles" && field !== "ci" && field !== "machines") return refusal("invalid_request", 400, `Unknown field ${field}.`, { field });
  if (patch.apiAccessDefault !== undefined && patch.apiAccessDefault !== "owner" && patch.apiAccessDefault !== "org") {
    return refusal("invalid_request", 400, "apiAccessDefault is owner or org.", { field: "apiAccessDefault" });
  }
  if (patch.slackFiles !== undefined && patch.slackFiles !== "copy" && patch.slackFiles !== "link") {
    return refusal("invalid_request", 400, "slackFiles is copy or link.", { field: "slackFiles" });
  }
  let ci: OrgCiSettings | null = null;
  if (patch.ci !== undefined) {
    const checked = checkCiPatch(patch.ci);
    if (!checked.ok) return checked;
    ci = checked.patch;
  }
  let machines: Pick<OrgMachinesSettings, "alwaysOn" | "burst" | "capUsd"> | null = null;
  if (patch.machines !== undefined) {
    const checked = checkMachinesPatch(sql, patch.machines);
    if (!checked.ok) return checked;
    machines = checked.patch;
  }
  if (patch.apiAccessDefault !== undefined) sql.exec("UPDATE meta SET api_access_default = ? WHERE k = 1", patch.apiAccessDefault);
  if (patch.slackFiles !== undefined) sql.exec("UPDATE meta SET slack_files = ? WHERE k = 1", patch.slackFiles);
  if (ci) applyCiPatch(sql, ci);
  if (machines) applyMachinesPatch(sql, Date.now(), machines);
  return { ok: true, settings: settings(sql) };
}

// ------------------------------------------------------------------ create (spec 40.1)

export function createSession(
  sql: Sql,
  now: number,
  p: Principal,
  body: CreateSession,
  hash: string,
  machine: string,
  surfaces: SurfaceSpec[],
): Reply<{ session: SessionRow; place: null; duplicate: boolean; acts: boolean }> {
  if (body.id !== undefined && !isSessionId(body.id)) return refusal("invalid_request", 400, "id must be cs_ and 16 lowercase Crockford base32 characters.", { field: "id" });
  if (body.turnId !== undefined && !(isId("tn", body.turnId) && body.input !== undefined)) return refusal("invalid_request", 400, "turnId is tn_ and 12 lowercase Crockford base32 characters, sent only with input.", { field: "turnId" });
  if (body.parent !== undefined && body.parent !== null && !isSessionId(body.parent)) return refusal("invalid_request", 400, "parent is a session id, or null for the top level.", { field: "parent" });
  if (p.kind === "platform") return refusal("forbidden", 403);
  const id = body.id ?? mintId("cs");
  return transact(sql, now, (tx) => {
    const by = byOf(p);
    let owner = p.subject;
    let person = body.person ?? { name: null, email: null };
    let origin: Origin = body.origin ?? { type: apiVia(p.via), client: null, slack: null };
    // The agent that starts it, and the thread it goes under (design 026 5.5).
    let starter: SessionRec | null = null;
    let parent: SessionRec | null = null;
    const noParent = () => refusal("not_found", 404, "No such thread to start it under.");
    // An older client names the track whose thread it goes under.
    const named = body.parent !== undefined ? body.parent : body.trackId !== undefined ? (threadOfTrack(sql, body.trackId)?.id ?? "") : undefined;
    if (p.kind === "agent") {
      starter = readSession(sql, p.session ?? "");
      if (!starter) return notFound();
      if (starter.role === "actor") return refusal("forbidden", 403, "A person's actor starts threads only by routing.");
      owner = starter.owner;
      person = { name: starter.owner_name, email: starter.owner_email };
      const from = parse<Origin>(starter.origin, { type: "api", client: null, slack: null });
      origin = { type: from.type, client: from.client, slack: null };
      // What a bot's conversation starts goes beneath the bot (design 028 5.1): a runner names itself when it is told no place.
      if (named === undefined || named === starter.id) parent = selfOf(sql, starter) ?? starter;
      else if (named !== null) {
        // Under a thread it acts on, or another top-level thread of the same owner that acts as it does.
        const t = readSession(sql, named);
        if (!t || t.role === "actor" || !(reach(sql, p, t) === "act" || (t.parent_session === null && t.owner === owner && t.subject === starter.subject))) return noParent();
        parent = t;
      }
    } else if (typeof named === "string") {
      const t = readSession(sql, named);
      if (!t || t.role === "actor" || !ownsSession(p, t)) return noParent();
      parent = t;
    }

    const acts = (s: SessionRec) => p.kind !== "agent" || reach(sql, p, s) === "act";
    const existing = readSession(sql, id);
    if (existing) {
      // The same owner and body: the first call's answer. Anything else: taken, seen or not (spec 19.2).
      if (existing.owner === owner && existing.create_hash === hash) return { ok: true, session: apiSession(sql, existing, p), place: null, duplicate: true, acts: acts(existing) };
      return refusal("taken", 409, "A session with this id exists.");
    }

    // Nothing begins as a published bot that takes no message (design 031 1).
    const closed = parent ?? starter ? closedOf(sql, (parent ?? starter)!) : null;
    if (closed) return refusal("refused", 409, CLOSED_WORDS[closed], { reason: closed });
    const no = startRefusal(sql, starter?.subject ?? null, parent?.id ?? null);
    if (no === "bot_boundary") return refusal("refused", 409, starter ? "What a published bot starts goes beneath the bot. Leave the parent out." : WORDS.bot_boundary!, { reason: no });
    if (no === "is_conversation") return refusal("refused", 409, "Nothing is started under a bot's conversation. Start it under the bot.", { reason: "is_conversation" });
    if (no) return refusal("refused", 409, "Threads go at most three deep. Start it under a thread higher up, or at the top level.", { reason: "too_deep" });
    if (starter) {
      // The open, unfinished threads this agent started, wherever they live. A person's start is never refused by count.
      // A bot and its conversations are one starter (design 028 5.1).
      const self = isSelf(starter) ? starter : selfOf(sql, starter);
      const starters = self ? agentsOf(sql, self) : [by];
      const started = sql.exec<{ c: number }>(
        `SELECT COUNT(*) AS c FROM session WHERE created_by IN (${starters.map(() => "?").join(", ")}) AND done_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM proposal WHERE target = session.id AND kind = 'done' AND state = 'open' AND by = 'agent:' || session.id)`,
        ...starters,
      )[0]!.c;
      if (started >= AGENT_THREADS_MAX) return refusal("refused", 409, "This agent has too many open threads. Wait for some to finish, or ask the person to mark some Done.", { reason: "too_many_threads" });
    }

    // Who may use it (spec 36.2): a thread under another is its parent's, and one an agent starts at the
    // top level that agent's; else as asked, else the organization's default; a Slack session is its
    // owner's, driven by `writers` (by the organization's Slack default).
    const writers = body.writers ?? (origin.type === "slack" && slackAccessDefault(sql) === "owner" ? [`user:${owner}`] : ("members" as const));
    let rows = { audience: audienceOf(owner, origin), writers: writers as "members" | string[] };
    const from = parent ?? starter;
    if (body.access !== undefined && (!isMember(p) || origin.type === "slack" || from)) return refusal("invalid_request", 400, "access is a member's, for a top-level session not from Slack.", { field: "access" });
    if (from) rows = { audience: from.audience, writers: parse<"members" | string[]>(from.writers, "members") };
    else if (origin.type !== "slack") {
      const wanted = body.access !== undefined ? parseAccess(sql, body.access) : { mode: settings(sql).apiAccessDefault, people: [] };
      if ("ok" in wanted) return wanted;
      rows = accessRows(owner, { mode: wanted.mode, people: wanted.people.filter((m) => m !== owner) });
    }
    const summary = emptySummary({ model: body.model, effort: body.effort, mode: body.mode, speed: body.speed }, body.title === undefined && body.input ? titleFrom(body.input) : null);
    const made: NewSession = {
      id,
      owner,
      ownerName: person.name,
      ownerEmail: person.email,
      origin,
      slackThreadKey: body.slackThread ?? null,
      machine,
      createdBy: by,
      title: body.title || null,
      titleBy: body.title ? by : null,
      writers: rows.writers,
      metadata: body.metadata,
      summary,
      createHash: hash,
      audience: rows.audience,
      parentSession: parent?.id ?? null,
    };
    startThread(tx, made, { harness: body.harness, trace: body.trace, firstInput: body.input, turnId: body.turnId, as: p, attachments: body.attachments }, surfaces);
    if (starter?.slack_thread_key) tx.owe({ group: id, call: "Slack.announce", body: { sessionId: id, parent: starter.id, brief: (body.input ?? "").slice(0, 280) } });
    const s = readSession(sql, id)!;
    return { ok: true, session: apiSession(sql, s, p), place: null, duplicate: false, acts: acts(s) };
  });
}

/**
 * Whether a thread started by a thread in Slack is still to be announced there: it exists and is no bot. Where it was
 * placed is not asked: a thread started from Slack is announced there wherever it is put, as before.
 */
export function announced(sql: Sql, sessionId: string): boolean {
  const s = readSession(sql, sessionId);
  return s !== null && s.bot !== 1;
}

/** `Slack.announce` answered: the child's thread key (spec 40.1), and the thread connected as a surface (design 022 3.1). */
export function setSlackThread(sql: Sql, now: number, sessionId: string, key: string, surface: SurfaceSpec | null): void {
  transact(sql, now, (tx) => {
    // It became a bot while Slack answered: the key is dropped, so no bot is ever bound to Slack.
    if (!announced(sql, sessionId)) return;
    sql.exec("UPDATE session SET slack_thread_key = ? WHERE id = ?", key, sessionId);
    if (surface && readSession(sql, sessionId)) connect(tx, sessionId, [surface]);
  });
}

/** A surface a message was first written from (the SessionLog's owed call, design 022 3.1): idempotent by its id. */
export function addSurface(sql: Sql, now: number, sessionId: string, surface: SurfaceSpec): void {
  transact(sql, now, (tx) => {
    if (readSession(sql, sessionId)) connect(tx, sessionId, [surface]);
  });
}

// ------------------------------------------------------------------ get, patch

export function getSession(sql: Sql, p: Principal, id: string): Reply<{ session: SessionRow }> {
  const s = readSession(sql, id);
  if (!s || !seesSession(sql, p, s)) return notFound();
  return { ok: true, session: apiSession(sql, s, p) };
}

/** What is said to who would delete a published bot (design 031 1): those it talked to keep what was said. */
export const NOT_DELETED = "A published bot is not deleted: those who talked to it keep what was said. Mark it Done, which closes it to everyone.";

const STATUS_OF: Record<string, number> = { not_found: 404, invalid_request: 400, forbidden: 403 };

const WORDS: Record<string, string> = {
  not_top: "Only a top-level session can be a bot.",
  conversation_taken: "Another session has the id its owner's conversation with it would have.",
  slack_thread: "A thread in Slack cannot be a bot yet.",
  is_conversation: "A bot's conversation ends with its bot, stays where it is, and is not a bot itself.",
  bot_access: "Who reads a bot, its conversations and what a published one works on is not set on them.",
  published: NOT_DELETED,
  bot_ended: CLOSED_WORDS.bot_ended,
  bot_boundary: "Only a published bot starts threads beneath it, and nothing moves in or out of there.",
};

/** A mutation run for the session API (spec 37.2): its refusal as the API's. */
const mutation = (tx: Tx, p: Principal, name: string, args: Record<string, unknown>): Refusal | null => refusalFrom(runMutation(tx, p, name, args));
function refusalFrom(out: MutationOutcome): Refusal | null {
  if (out.ok) return null;
  if (out.code === "not_found") return notFound();
  const { ok: _ok, code, reason, ...more } = out;
  return refusal(code, STATUS_OF[code] ?? 409, reason === undefined ? undefined : WORDS[reason], { ...more, reason });
}

const speakerOnly = (s: SessionRec): Refusal =>
  refusal("forbidden", 403, ofSeveral(s) ? "This conversation is a thread in Slack that several people write in. Nobody changes it here." : "Only the person whose conversation it is changes it, while they may talk to the bot.", { reason: "speaker_only" });

/** A bot's agent ends a thread with an outcome, which `archived` has no room for: said of the field that was sent. */
const ended = (refused: Refusal | null): Refusal | null =>
  refused?.code === "invalid_request" ? refusal("invalid_request", 400, "A bot's agent cannot archive a session here: ending one takes an outcome.", { field: "archived" }) : refused;

export function patchSession(sql: Sql, now: number, p: Principal, id: string, patch: SessionPatch): Reply<{ session: SessionRow }> {
  return transact(sql, now, (tx) => {
    const s = readSession(sql, id);
    // Owner first (spec 36.1): to anyone who may not use it the session does not exist, an admin included.
    if (!s || !seesSession(sql, p, s)) return notFound();
    // A person it is shared with uses it but changes nothing of it: its title, archive, metadata and settings are its owner's.
    const fields = patch.title !== undefined || patch.archived !== undefined || patch.metadata !== undefined || patch.settings !== undefined;
    // Of a published bot's conversation they are its person's, and not the bot's owner's (design 031 2).
    if (fields && isMember(p) && !holdsSession(sql, p, s))
      return ofSpeaker(s) ? speakerOnly(s) : ownerOnly("Only the session's owner can rename, archive or change its settings.");
    // An agent changes only what it acts on, and its parent, as `reach` has it; one that merely reads a thread changes nothing of it.
    if (fields && p.kind === "agent" && !["act", "tell"].includes(reach(sql, p, s) ?? "")) return notFound();
    const done = s.done_at;
    let refused: Refusal | null = null;
    // All or nothing: one refused part undoes the parts before it.
    tx.attempt(() => {
      if (patch.title !== undefined && patch.title !== s.title) refused = mutation(tx, p, "thread.rename", { sid: id, title: patch.title });
      if (!refused && patch.archived === true && done === null) refused = ended(mutation(tx, p, "thread.done", { sid: id }));
      if (!refused && patch.archived === false && done !== null) refused = mutation(tx, p, "thread.reopen", { sid: id });
      if (!refused && patch.metadata !== undefined) {
        const metadata = parse<Record<string, string>>(s.metadata, {});
        for (const [key, value] of Object.entries(patch.metadata)) {
          if (value === null) delete metadata[key];
          else metadata[key] = value;
        }
        if (Object.keys(metadata).length > 20) refused = refusal("invalid_request", 400, "At most 20 metadata keys.", { field: "metadata" });
        else {
          sql.exec("UPDATE session SET metadata = ? WHERE id = ?", JSON.stringify(metadata), id);
          tx.stamp("session", id);
        }
      }
      if (!refused && patch.access !== undefined) {
        const slack = parse<Origin>(s.origin, { type: "api", client: null, slack: null }).type === "slack";
        if (slack) refused = refusal("forbidden", 403, "A Slack session's access is set in its thread (`!access`).", { reason: "access_in_slack" });
        else if (isMember(p) && ownsSession(p, s) && (isSelf(s) || isConversation(sql, s) || s.subject !== null)) refused = refusal("refused", 409, WORDS.bot_access, { reason: "bot_access" });
        else if (!managesAccess(sql, p, s)) refused = ownerOnly("Only the session's owner can change who has access. Ask them to share it.");
        else {
          const wanted = parseAccess(sql, patch.access);
          if ("ok" in wanted) refused = wanted;
          else setAccessOf(tx, s, wanted);
        }
      }
      if (!refused && patch.settings !== undefined) {
        // Checked as SessionLog will check it, so a write the log would refuse is not owed with the rest.
        const access = accessOf(sql, id);
        if (!access || !mayWrite(p, "settings", access, id)) refused = refusal("forbidden", 403, "Only a person who may write to the session changes its settings.", { reason: "settings_writer_only" });
        // A conversation has none of its own: its bot's, set there, reach each of them (design 028 5.1).
        else if (isConversation(sql, s)) refused = refusal("refused", 409, "A bot's conversation takes its bot's settings: change them on the bot.", { reason: "is_conversation" });
        else {
          tx.accept(id, { id: patch.settings.id, kind: "settings", body: patch.settings.body, trace: patch.settings.trace }, p);
          for (const c of conversationsOf(sql, s)) tx.accept(c.id, { id: `ie_${crockfordNow(`${patch.settings.id}\0${c.id}`, 16)}`, kind: "settings", body: patch.settings.body, trace: patch.settings.trace }, p);
        }
      }
      if (!refused && patch.aside !== undefined) {
        if (!holdsSession(sql, p, s)) refused = ofSpeaker(s) ? speakerOnly(s) : refusal("forbidden", 403, "Only the session's owner sets it aside.", { reason: "aside_owner_only" });
        else if (patch.aside !== null && !/^[\x21-\x7e]{1,255}$/.test(patch.aside)) refused = refusal("invalid_request", 400, "ref is 1 to 255 printable characters.", { field: "ref" });
        else {
          sql.exec("UPDATE session SET aside = ? WHERE id = ?", patch.aside, id);
          tx.stamp("session", id);
        }
      }
      return { ok: refused === null };
    });
    if (refused) return refused;
    const after = readSession(sql, id)!;
    return { ok: true, session: apiSession(sql, after, p) };
  });
}

// ------------------------------------------------------------------ list

const STATUSES = ["starting", "running", "waiting", "idle", "suspended"];
const invalid = (field: string, message: string): Refusal => refusal("invalid_request", 400, message, { field });

/** 32-bit FNV-1a, hex: a filter set's fingerprint in a cursor (not a security boundary). */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

/** A Slack thread's key, or the `LIKE` pattern of one from its link (`…/archives/<channel>/p<ts>`). */
function slackThreadMatch(text: string): { sql: string; arg: string } {
  const link = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(text);
  if (link) return { sql: "slack_thread_key LIKE ?", arg: `%:${link[1]}:${link[2]}.${link[3]}` };
  return { sql: "slack_thread_key = ?", arg: text };
}

/** `GET /sessions` as today (filters, order, cursor), over Org's rows; plus `slackThread`. An agent lists itself and the threads under it. */
export function listSessions(sql: Sql, p: Principal, q: ListQuery): Reply<SessionPage> {
  const where = ["role IS NOT 'actor'"];
  const args: unknown[] = [];
  const owner = q.owner ?? (p.kind === "agent" || p.kind === "platform" ? "anyone" : "me");
  if (p.kind === "agent") {
    where.push("id IN (WITH RECURSIVE under(id) AS (SELECT ? UNION SELECT c.id FROM session c JOIN under ON c.parent_session = under.id) SELECT id FROM under)");
    args.push(p.session ?? "");
  } else if (p.kind !== "platform") {
    const sees = memberSees(p);
    where.push(sees.sql);
    args.push(...sees.args);
  }
  if (owner === "me") {
    where.push("owner = ?");
    args.push(p.subject);
  } else if (owner !== "anyone") {
    if (!/^usr_[0-9a-z]{1,64}$/.test(owner)) return invalid("owner", "owner is me, anyone or a member id.");
    where.push("owner = ?");
    args.push(owner);
  }
  const statuses = q.status ?? [];
  if (statuses.some((s) => !STATUSES.includes(s))) return invalid("status", `status must be among ${STATUSES.join(", ")}.`);
  if (statuses.length) {
    where.push(`COALESCE(json_extract(summary, '$.status'), CASE WHEN json_extract(summary, '$.activeTurnId') IS NOT NULL OR json_array_length(COALESCE(json_extract(summary, '$.queued'), '[]')) > 0 THEN 'starting' ELSE 'idle' END) IN (${statuses.map(() => "?").join(",")})`);
    args.push(...statuses);
  }
  const origins = q.origin ?? [];
  if (origins.length) {
    // `app` and `dashboard` are one kind (design 022 X14): either matches both.
    const types = [...new Set(origins.flatMap((o) => (o === "app" || o === "dashboard" ? ["app", "dashboard"] : [o])))];
    where.push(`json_extract(origin, '$.type') IN (${types.map(() => "?").join(",")})`);
    args.push(...types);
  }
  const archived = q.archived ?? false;
  if (archived !== "all") where.push(`done_at IS ${archived ? "NOT NULL" : "NULL"}`);
  const metadata = Object.entries(q.metadata ?? {});
  for (const [k, value] of metadata) {
    where.push("json_extract(metadata, ?) = ?");
    args.push(`$."${k.replace(/["\\]/g, "")}"`, value);
  }
  if (q.q) {
    where.push("COALESCE(title, json_extract(summary, '$.agentTitle'), json_extract(summary, '$.title'), 'Untitled') LIKE ? ESCAPE '\\'");
    args.push(`%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  if (q.parent) {
    if (!isSessionId(q.parent)) return invalid("parent", "parent is a session id.");
    where.push("parent_session = ?");
    args.push(q.parent);
  }
  if (q.slackThread) {
    const match = slackThreadMatch(q.slackThread);
    where.push(match.sql);
    args.push(match.arg);
  }
  const order = q.order ?? "active";
  if (order !== "active" && order !== "created") return invalid("order", "order is active or created.");
  const column = order === "active" ? "COALESCE(last_active_at, created_at)" : "created_at";
  const limit = q.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return invalid("limit", "limit is 1 to 100.");
  // The cursor binds the filters it was made under: another set is invalid_cursor.
  const filter = fnv1a(JSON.stringify([owner, [...statuses].sort(), [...origins].sort(), archived, [...metadata].sort(), q.q ?? "", q.slackThread ?? "", ...(q.parent ? [q.parent] : [])]));
  if (q.cursor) {
    const c = cursor.read("p", q.cursor);
    if (!c || c[0] !== order || c[3] !== filter || typeof c[1] !== "number" || !isSessionId(c[2])) {
      return refusal("invalid_cursor", 400, "The cursor is not valid for this list.");
    }
    where.push(`(${column} < ? OR (${column} = ? AND id < ?))`);
    args.push(c[1], c[1], c[2]);
  }
  const rows = sql.exec<SessionRec>(`SELECT * FROM session WHERE ${where.join(" AND ")} ORDER BY ${column} DESC, id DESC LIMIT ?`, ...args, limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > limit && last ? cursor.encode("p", [order, order === "active" ? (last.last_active_at ?? last.created_at) : last.created_at, last.id, filter]) : null;
  // Each row carries its parent and Done (design 026 7.4), which is all Inspect's list needs of its place.
  const sessions = page.map((s) => apiSession(sql, s, p));
  return { ok: true, sessions, nextCursor };
}

// ------------------------------------------------------------------ access

export const access = (sql: Sql, sessionId: string): Access | null => accessOf(sql, sessionId);

export function forHost(sql: Sql, machine: string): { sessions: { sessionId: string; access: Access; surfaces: SessionSurface[] }[]; admins: string[]; knowledge: string | null; ci: OrgCiSettings } {
  const sessions = sql
    .exec<{ id: string }>("SELECT id FROM session WHERE machine = ? ORDER BY id", machine)
    .map((row) => ({ sessionId: row.id, access: accessOf(sql, row.id)!, surfaces: surfacesOf(sql, row.id) }));
  return { sessions, admins: adminsOf(sql), knowledge: fullName(storedRepository(sql)), ci: ciSettings(sql) };
}

export { visible };
