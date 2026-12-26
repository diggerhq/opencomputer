// Attachments (work 126): the rows of what people upload for a message, over Org's `attachment`
// table. Pure functions over `Sql`; a refusal is a value. The bytes are the store's
// (attachments/store.ts); Org owes `Attachments.delete` and `Attachments.removeAll` to it.
//
// A row's life (section 3): `uploading` (the row made, the uploader holds a signed URL) → `ready`
// (the object is stored, `etag` set) → `attached` (a turn named it; more may) ; any of the first
// two → `deleted` (kept ATTACHMENT_DELETED_KEEP_MS so a late reference answers 410). A row tied to
// an event also goes `uploading` → `failed` → `uploading` (design 022, 5.1; below).
// A signed upload URL outlives the row it was made for, so a deleted row's object is deleted twice:
// at once, and again when no URL made for it can still be valid (`purge_at`).
// The quota is taken at create, from the declared size, so parallel uploads cannot overshoot.
//
// `by` is the uploader's spec 34.1 string (`user:usr_…`), as `created_by` of a session is.
//
// An agent's files (design 022, 5.1, 5.3): the session's own agent, and no other, creates rows in its
// own session, each naming the event that shares it (`event_id`). Such a row is `attached` on complete,
// `failed` when it cannot be stored (`note` says why; it counts and keeps no bytes, and its creator may
// upload to it again), completed only by its creator, kept as long as its session, and retracted by a
// writer or the platform in any state.
// `external` is where a person's Slack file came from; `slack_file_id` and `slack_message_ts` are
// private, indexed so a deletion in Slack finds its rows.

import { byOf, mayWrite, type Access, type Principal } from "../../auth/principal.js";
import { alarms } from "../../durable/alarms.js";
import { owed } from "../../durable/outbox.js";
import type { Refusal, Reply } from "../../durable/rpc-reply.js";
import type { Sql } from "../../durable/sql.js";
import { isId, isMemberId, isSessionId } from "../../ids/session-ids.js";
import { accessOf } from "./access.js";
import { sharedWith } from "./audience.js";
import { ATTACHMENT_DELETED_KEEP_MS, ATTACHMENT_LATE_UPLOAD_MS, ATTACHMENT_ORG_BYTES_MAX, ATTACHMENT_ORPHAN_TTL_MS, ATTACHMENT_SESSION_BYTES_MAX, ATTACHMENT_UPLOADING_TTL_MS } from "./limits.js";
import { readSession, type SessionRec } from "./records.js";
import { isMember, isOwnSession, seesSession } from "./who-may.js";

// As sessions.ts's `refusal`; its own so remove-session.ts → here → sessions.ts → the mutations is no cycle.
const refusal = (code: string, status: number, message?: string, more: Record<string, unknown> = {}): Refusal => ({ ...more, ok: false, code, status, ...(message ? { message } : {}) });

export type AttachmentState = "uploading" | "ready" | "attached" | "failed" | "deleted";

export interface AttachmentRec {
  id: string;
  session_id: string;
  by: string;
  name: string;
  mimetype: string;
  bytes: number;
  state: AttachmentState;
  etag: string | null;
  turn_id: string | null;
  message_id: string | null;
  created_at: number;
  state_at: number;
  purge_at: number | null;
  author: string | null;
  /** JSON of `AttachmentExternal`, or null. */
  external: string | null;
  event_id: string | null;
  note: string | null;
  slack_file_id: string | null;
  slack_message_ts: string | null;
  /** A row moved to another session (sent elsewhere, `move`): the session whose prefix holds its object. Null: its own. */
  object_session: string | null;
}

/** The session whose prefix in the store holds the row's object (`<org>/<session>/<id>`). */
export const objectSessionOf = (r: Pick<AttachmentRec, "session_id" | "object_session">): string => r.object_session ?? r.session_id;

/** Where a person's Slack file came from (design 022, 5.3), as on `AttachmentRef`. */
export interface AttachmentExternal {
  surfaceId: string;
  url: string;
}

/** The API's object (section 4). */
export interface Attachment {
  id: string;
  sessionId: string;
  by: string;
  name: string;
  mimetype: string;
  bytes: number;
  state: AttachmentState;
  etag: string | null;
  createdAt: string;
  /** The person a Slack file came from, in `by`'s form; null when we cannot name them; otherwise `by`. */
  author: string | null;
  external: AttachmentExternal | null;
  /** Why a `failed` row is; null in every other state. */
  note: string | null;
  attachedTo: { turnId: string | null; messageId: string | null; eventId: string | null } | null;
}

/** What a turn carries of each attachment (`message.received.attachments`). */
export interface AttachmentMeta {
  id: string;
  name: string;
  mimetype: string;
  bytes: number;
}

export interface AttachmentSpec {
  name: string;
  mimetype: string;
  bytes: number;
  /** The session's own agent's (design 022, 7.2): the event that shares the file, required from it. */
  eventId?: string;
  turnId?: string | null;
  /** Only with `external`: the poster of a Slack file, or null. */
  author?: string | null;
  external?: AttachmentExternal | null;
  /** Private: what a deletion in Slack names (5.3). */
  slack?: { fileId: string; messageTs: string } | null;
}

/** What the runner says of a file it could not store (design 022, 5.1). */
export interface AttachmentFailure {
  reason: string;
  name: string;
  mimetype: string;
  bytes: number;
  eventId: string;
  turnId: string | null;
}

/** A failed row's `note` is at most this long (design 022, 5.1). */
export const ATTACHMENT_NOTE_MAX = 200;

/** The alarm purpose of the sweep (section 3): armed for the next row that falls due. */
export const SWEEP_PURPOSE = "attachments";

export const readAttachment = (sql: Sql, id: string): AttachmentRec | null => sql.exec<AttachmentRec>("SELECT * FROM attachment WHERE id = ?", id)[0] ?? null;

export function apiAttachment(r: AttachmentRec): Attachment {
  return {
    id: r.id,
    sessionId: r.session_id,
    by: r.by,
    name: r.name,
    mimetype: r.mimetype,
    bytes: r.bytes,
    state: r.state,
    etag: r.etag,
    createdAt: new Date(r.created_at).toISOString(),
    author: r.author ?? (r.external ? null : r.by),
    external: r.external ? (JSON.parse(r.external) as AttachmentExternal) : null,
    note: r.state === "failed" ? r.note : null,
    attachedTo: r.event_id ? { turnId: r.turn_id, messageId: null, eventId: r.event_id } : r.turn_id ? { turnId: r.turn_id, messageId: r.message_id, eventId: null } : null,
  };
}

/**
 * The read rule for a row with `external` (design 022, 5.3): a copy of a person's Slack file is for
 * the session's people and its own agent; another agent that sees the session gets the row, and no URL.
 */
export const urlRefused = (p: Principal, a: Pick<Attachment, "sessionId" | "external">): boolean => a.external != null && p.kind === "agent" && !isOwnSession(p, a.sessionId);

/** Only its creator completes a row tied to an event (design 022, 5.1); a composer row keeps 126's rule. */
export const completeRefused = (p: Principal, a: Pick<Attachment, "by" | "attachedTo">): boolean => a.attachedTo?.eventId != null && a.by !== byOf(p);

const metaOf = (r: AttachmentRec): AttachmentMeta => ({ id: r.id, name: r.name, mimetype: r.mimetype, bytes: r.bytes });

const notFound = (id?: string) => refusal("attachment_not_found", 404, "No such attachment.", id ? { attachmentId: id } : {});
const deleted = (id?: string) => refusal("attachment_deleted", 410, "The attachment was deleted.", id ? { attachmentId: id } : {});
const inUse = (id?: string) => refusal("attachment_in_use", 409, "The attachment is attached to a message.", id ? { attachmentId: id } : {});
export const notCreator = () => refusal("forbidden", 403, "Only its creator completes a file shared in a session.", { reason: "not_creator" });
const failed = (id?: string) => refusal("attachment_failed", 409, "The attachment could not be stored.", id ? { attachmentId: id } : {});

/** The rows that count against the quota: not `failed` (design 022, 5.1), not `deleted`. */
const COUNTED = "state NOT IN ('failed', 'deleted')";

// ------------------------------------------------------------------ who may (section 6)

/** Whether `p` may read the session, as Org's one rule says; false when Org has no such session. */
function readsSession(sql: Sql, p: Principal, sessionId: string): boolean {
  const s = readSession(sql, sessionId);
  return s !== null && seesSession(sql, p, s);
}

/** Whether `p` may read this attachment: its uploader, or one who may read its session. */
const visibleTo = (sql: Sql, p: Principal, r: AttachmentRec): boolean => r.by === byOf(p) || readsSession(sql, p, r.session_id);

/**
 * Whether `p` may write to the session (a `turn`), when Org holds it: `ok`; not seen: `not_found`;
 * seen but not a writer: `forbidden`. Absent from Org (a draft's session, not yet created): `none`.
 */
function writesSession(sql: Sql, p: Principal, sessionId: string): "ok" | "not_found" | "forbidden" | "none" {
  const s = readSession(sql, sessionId);
  if (!s) return "none";
  if (!seesSession(sql, p, s)) return "not_found";
  const access = accessOf(sql, sessionId);
  return access && mayWrite(p, "turn", access, sessionId) ? "ok" : "forbidden";
}

/** Whether the uploader (a `by` string) is a writer of the session, by its rows. */
function uploaderWrites(s: SessionRec, access: Access, by: string): boolean {
  if (access.writers !== "members") return access.writers.includes(by);
  return by === `user:${access.owner}` || s.audience === "org" || sharedWith(s).includes(by) || access.readers.includes(by);
}

// ------------------------------------------------------------------ the sweep's alarm

/** Org holds the row's session. */
const HELD = "EXISTS (SELECT 1 FROM session WHERE id = attachment.session_id)";
/** A deleted row the sweep drops past its keep: not tied to an event, or its session is gone (design 022, 5.1). */
const DROPPABLE = `(event_id IS NULL OR NOT ${HELD})`;

/** When the next row falls due to the sweep, or null. */
function nextDue(sql: Sql): number | null {
  return (
    sql.exec<{ at: number | null }>(
      `SELECT MIN(CASE state
         WHEN 'uploading' THEN state_at + ?
         WHEN 'deleted' THEN (CASE WHEN ${DROPPABLE} THEN COALESCE(purge_at, state_at + ?) ELSE purge_at END)
         WHEN 'failed' THEN purge_at
         ELSE (CASE WHEN ${HELD} THEN NULL ELSE state_at + ? END)
       END) AS at FROM attachment`,
      ATTACHMENT_UPLOADING_TTL_MS,
      ATTACHMENT_DELETED_KEEP_MS,
      ATTACHMENT_ORPHAN_TTL_MS,
    )[0]?.at ?? null
  );
}

function arm(sql: Sql): void {
  const at = nextDue(sql);
  if (at === null) alarms.clear(sql, SWEEP_PURPOSE);
  else alarms.set(sql, SWEEP_PURPOSE, at);
}

function oweDelete(sql: Sql, r: Pick<AttachmentRec, "id" | "session_id" | "object_session">): void {
  owed.add(sql, { group: `attachments:${r.session_id}`, key: `attachment:${r.id}`, call: "Attachments.delete", body: { sessionId: objectSessionOf(r), id: r.id } });
}

/**
 * The row becomes `deleted`: its object's delete is owed now, and once more when an upload can no longer land.
 * A row tied to an event keeps what it is attached to, so "removed" stays readable in its place (design 022, 5.1).
 */
function markDeleted(sql: Sql, now: number, r: Pick<AttachmentRec, "id" | "session_id" | "object_session">): void {
  sql.exec(
    "UPDATE attachment SET state = 'deleted', state_at = ?, turn_id = CASE WHEN event_id IS NULL THEN NULL ELSE turn_id END, message_id = NULL, purge_at = ? WHERE id = ?",
    now,
    now + ATTACHMENT_LATE_UPLOAD_MS,
    r.id,
  );
  oweDelete(sql, r);
}

/** A Slack poster not linked to a member, as `user:` gives it (`slack:<team>:<user>`, actors/slack/durable-object.ts). */
const SLACK_SUBJECT = /^slack:[^:\s]{1,64}:[A-Z0-9]{1,32}$/;
const isBy = (v: string): boolean =>
  v === "platform" || (v.startsWith("user:") && (isMemberId(v.slice(5)) || SLACK_SUBJECT.test(v.slice(5)))) || (v.startsWith("agent:") && isSessionId(v.slice(6)));

/** The agent's fields of a create, checked; a refusal names the field. Null when they are well formed. */
function agentFieldsRefused(spec: AttachmentSpec): Refusal | null {
  const bad = (field: string, message: string) => refusal("invalid_request", 400, message, { field });
  if (!isId("ev", spec.eventId)) return bad("eventId", "eventId must be ev_ and 16 lowercase Crockford base32 characters.");
  if (spec.turnId != null && !isId("tn", spec.turnId)) return bad("turnId", "turnId must be null or tn_ and 12 lowercase Crockford base32 characters.");
  const ext = spec.external;
  if (ext != null) {
    if (typeof ext !== "object" || !isId("sf", ext.surfaceId)) return bad("external.surfaceId", "external.surfaceId must be sf_ and 16 lowercase Crockford base32 characters.");
    if (typeof ext.url !== "string" || ext.url.length > 2048 || !/^https:\/\/[^\s]+$/.test(ext.url)) return bad("external.url", "external.url must be an https URL.");
  }
  if (spec.author !== undefined) {
    if (ext == null) return bad("author", "author is given only with external: otherwise it is the uploader.");
    if (spec.author !== null && (typeof spec.author !== "string" || !isBy(spec.author))) return bad("author", "author must be null or in by's form.");
  }
  const sl = spec.slack;
  if (sl != null) {
    if (typeof sl !== "object" || typeof sl.fileId !== "string" || !/^[A-Z0-9]{1,32}$/.test(sl.fileId)) return bad("slack.fileId", "slack.fileId must be a Slack file id.");
    if (typeof sl.messageTs !== "string" || !/^\d{1,12}\.\d{1,8}$/.test(sl.messageTs)) return bad("slack.messageTs", "slack.messageTs must be a Slack message ts.");
  }
  return null;
}

/** What only the session's own agent gives on a create (design 022, 7.2); the route passes these on. */
export const AGENT_FIELDS = ["eventId", "turnId", "author", "external", "slack"] as const;
const hasAgentFields = (spec: AttachmentSpec): boolean => AGENT_FIELDS.some((k) => spec[k] !== undefined);

type AgentColumns = Pick<AttachmentRec, "turn_id" | "author" | "external" | "slack_file_id" | "slack_message_ts">;

/** The columns a create's agent fields are stored as (`author` only with `external`). */
function agentColumns(spec: AttachmentSpec): AgentColumns {
  const ext = spec.external ?? null;
  return {
    turn_id: spec.turnId ?? null,
    author: ext ? (spec.author ?? null) : null,
    external: ext ? JSON.stringify({ surfaceId: ext.surfaceId, url: ext.url }) : null,
    slack_file_id: spec.slack?.fileId ?? null,
    slack_message_ts: spec.slack?.messageTs ?? null,
  };
}

const AGENT_COLUMNS = ["turn_id", "author", "external", "slack_file_id", "slack_message_ts"] as const;

/** The session's own agent (design 022, 9): its own session, held by Org. A parent's or a track's agent is refused. */
function agentCreates(sql: Sql, p: Principal, sessionId: string): Refusal | null {
  if (!isOwnSession(p, sessionId)) return refusal("forbidden", 403, "An agent uploads only to its own session.", { reason: "not_own_session" });
  if (!readSession(sql, sessionId)) return refusal("session_not_found", 404, "No such session.");
  return null;
}

function quotaRefused(sql: Sql, sessionId: string, bytes: number): Refusal | null {
  const sessionBytes = sql.exec<{ b: number | null }>(`SELECT SUM(bytes) AS b FROM attachment WHERE session_id = ? AND ${COUNTED}`, sessionId)[0]?.b ?? 0;
  if (sessionBytes + bytes > ATTACHMENT_SESSION_BYTES_MAX) return refusal("attachment_quota", 429, "The session's attachments are at their limit.", { limit: "session", max: ATTACHMENT_SESSION_BYTES_MAX });
  const orgBytes = sql.exec<{ b: number | null }>(`SELECT SUM(bytes) AS b FROM attachment WHERE ${COUNTED}`)[0]?.b ?? 0;
  if (orgBytes + bytes > ATTACHMENT_ORG_BYTES_MAX) return refusal("attachment_quota", 429, "The organization's attachments are at their limit.", { limit: "organization", max: ATTACHMENT_ORG_BYTES_MAX });
  return null;
}

// ------------------------------------------------------------------ create, ready (PUT, POST …/complete)

/**
 * The organization's `slackFiles` setting (design 022, 5.3): `copy`, the default, lets the session's own agent copy a
 * person's Slack file into the store; under `link` a create that carries `external` is refused, and the file stays a
 * link to Slack. `meta.slack_files`, NULL being the default.
 */
export function slackFilesSetting(sql: Sql): "copy" | "link" {
  return sql.exec<{ v: string | null }>("SELECT slack_files AS v FROM meta WHERE k = 1")[0]?.v === "link" ? "link" : "copy";
}

/**
 * The row of an upload, before any byte is sent (section 4). A member or a member's key, of a
 * session Org does not hold yet or one they may write to; or the session's own agent, naming the
 * event that shares the file (design 022, 5.1). Idempotent by id: the same uploader's same row
 * answers `created: false`; another's, or another name, type, size, session, event, turn, author,
 * `external` or Slack ids, is refused. The creator's create of a `failed` row uploads it again:
 * `uploading`, with the quota taken anew, the object's owed delete dropped, what the row has kept
 * (a create naming another turn, author, `external` or Slack ids is refused), and what it lacks taken
 * from the create (a row the runner failed before it had one has none of it). The quota is taken now.
 */
export function create(sql: Sql, now: number, p: Principal, sessionId: string, id: string, spec: AttachmentSpec): Reply<{ attachment: Attachment; created: boolean }> {
  if (p.kind === "agent") {
    const refused = agentCreates(sql, p, sessionId);
    if (refused) return refused;
  } else if (!isMember(p)) return refusal("forbidden", 403, "Only a member or the session's own agent uploads attachments.");
  else if (hasAgentFields(spec)) return refusal("invalid_request", 400, "eventId, turnId, author, external and slack are the session's own agent's.", { field: AGENT_FIELDS.find((k) => spec[k] !== undefined) });
  if (!isId("at", id)) return refusal("invalid_request", 400, "id must be at_ and 16 lowercase Crockford base32 characters.", { field: "attachmentId" });
  if (p.kind === "agent") {
    const refused = agentFieldsRefused(spec);
    if (refused) return refused;
    if (spec.external != null && slackFilesSetting(sql) === "link") return refusal("forbidden", 403, "This organization keeps people's Slack files in Slack (slackFiles: link).", { reason: "slack_files_link" });
  } else {
    switch (writesSession(sql, p, sessionId)) {
      case "not_found":
        return refusal("session_not_found", 404, "No such session.");
      case "forbidden":
        return refusal("forbidden", 403, "You may not write to this session.", { reason: "not_a_writer" });
    }
  }
  return sql.transaction(() => {
    const existing = readAttachment(sql, id);
    if (existing) {
      if (existing.state === "deleted") return deleted();
      if (existing.by !== byOf(p)) return refusal("forbidden", 403, "Another uploader created this attachment.");
      if (existing.session_id !== sessionId || existing.event_id !== (spec.eventId ?? null)) {
        return refusal("content_mismatch", 400, "The attachment was created in another session or for another event.");
      }
      const given = agentColumns(spec);
      if (existing.state === "failed") {
        // Uploaded again (5.1): what the row was created with is kept, so a create naming another value is refused
        // now, not on its retry; the bytes the runner now has may be named and sized anew, as the failed row counts none.
        if (AGENT_COLUMNS.some((c) => existing[c] !== null && existing[c] !== given[c])) {
          return refusal("content_mismatch", 400, "The attachment was created with another turn, author, external or Slack ids.");
        }
        const over = quotaRefused(sql, sessionId, spec.bytes);
        if (over) return over;
        // The object's delete, owed when the row failed, must not land on the new upload. A delete already in
        // flight cannot be stopped; the runner's upload can then be lost, and the row is swept to failed again.
        owed.drop(sql, { key: `attachment:${id}` });
        sql.exec(
          `UPDATE attachment SET state = 'uploading', name = ?, mimetype = ?, bytes = ?, etag = NULL, note = NULL, state_at = ?, purge_at = NULL,
             ${AGENT_COLUMNS.map((c) => `${c} = COALESCE(${c}, ?)`).join(", ")} WHERE id = ?`,
          spec.name,
          spec.mimetype,
          spec.bytes,
          now,
          ...AGENT_COLUMNS.map((c) => given[c]),
          id,
        );
        arm(sql);
        return { ok: true, attachment: apiAttachment(readAttachment(sql, id)!), created: false };
      }
      if (existing.name !== spec.name || existing.mimetype !== spec.mimetype || existing.bytes !== spec.bytes || (existing.event_id && AGENT_COLUMNS.some((c) => existing[c] !== given[c]))) {
        return refusal("content_mismatch", 400, "The attachment was created with another name, type, size, turn, author, external or Slack ids.");
      }
      return { ok: true, attachment: apiAttachment(existing), created: false };
    }
    const over = quotaRefused(sql, sessionId, spec.bytes);
    if (over) return over;
    const c = agentColumns(spec);
    sql.exec(
      `INSERT INTO attachment (id, session_id, by, name, mimetype, bytes, state, etag, turn_id, message_id, created_at, state_at,
         author, external, event_id, note, slack_file_id, slack_message_ts) VALUES (?, ?, ?, ?, ?, ?, 'uploading', NULL, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      id,
      sessionId,
      byOf(p),
      spec.name,
      spec.mimetype,
      spec.bytes,
      c.turn_id,
      now,
      now,
      c.author,
      c.external,
      spec.eventId ?? null,
      c.slack_file_id,
      c.slack_message_ts,
    );
    arm(sql);
    return { ok: true, attachment: apiAttachment(readAttachment(sql, id)!), created: true };
  });
}

/**
 * The object is stored: an `uploading` row is `ready` with its etag, or `attached` when it is tied to
 * an event (design 022, 5.1), which only its creator completes. One already `ready` or `attached`
 * stays as it is (a retry); a `failed` one is refused.
 */
export function ready(sql: Sql, now: number, p: Principal, id: string, etag: string): Reply<{ attachment: Attachment }> {
  const r = readAttachment(sql, id);
  if (!r) return notFound();
  if (completeRefused(p, apiAttachment(r))) return notCreator();
  if (r.state === "deleted") return deleted();
  if (r.state === "failed") return failed();
  if (r.state !== "uploading") return { ok: true, attachment: apiAttachment(r) };
  sql.exec("UPDATE attachment SET state = ?, etag = ?, state_at = ? WHERE id = ?", r.event_id ? "attached" : "ready", etag, now, id);
  arm(sql);
  return { ok: true, attachment: apiAttachment(readAttachment(sql, id)!) };
}

/**
 * The runner could not store the file (design 022, 5.1), the session's own agent only: an `uploading`
 * row becomes `failed`, or a `failed` row is made from the body when there is none; for a row that
 * exists only `reason` is used, and the rest of the body is not compared. Allowed over a
 * limit, as a failed row counts no bytes; one already `failed` answers as it is; `ready`, `attached`
 * and `deleted` are refused. A failed row keeps no bytes: its object's delete is owed now, and once
 * more when an upload URL made for it can no longer land, as a deleted row's is.
 */
export function fail(sql: Sql, now: number, p: Principal, sessionId: string, id: string, f: AttachmentFailure): Reply<{ attachment: Attachment }> {
  if (p.kind !== "agent") return refusal("forbidden", 403, "Only the session's own agent fails an attachment.");
  const refused = agentCreates(sql, p, sessionId);
  if (refused) return refused;
  if (!isId("at", id)) return refusal("invalid_request", 400, "id must be at_ and 16 lowercase Crockford base32 characters.", { field: "attachmentId" });
  const bad = agentFieldsRefused({ name: f.name, mimetype: f.mimetype, bytes: f.bytes, eventId: f.eventId, turnId: f.turnId });
  if (bad) return bad;
  const note = f.reason.slice(0, ATTACHMENT_NOTE_MAX);
  return sql.transaction(() => {
    const r = readAttachment(sql, id);
    if (r) {
      if (r.session_id !== sessionId || r.by !== byOf(p)) return notFound();
      if (r.state === "failed") return { ok: true, attachment: apiAttachment(r) };
      if (r.state !== "uploading") return refusal("invalid_state", 409, `The attachment is ${r.state}.`, { state: r.state, attachmentId: id });
      sql.exec("UPDATE attachment SET state = 'failed', note = ?, state_at = ?, purge_at = ? WHERE id = ?", note, now, now + ATTACHMENT_LATE_UPLOAD_MS, id);
      oweDelete(sql, r);
    } else {
      sql.exec(
        `INSERT INTO attachment (id, session_id, by, name, mimetype, bytes, state, etag, turn_id, message_id, created_at, state_at, event_id, note)
           VALUES (?, ?, ?, ?, ?, ?, 'failed', NULL, ?, NULL, ?, ?, ?, ?)`,
        id,
        sessionId,
        byOf(p),
        f.name,
        f.mimetype,
        f.bytes,
        f.turnId,
        now,
        now,
        f.eventId,
        note,
      );
    }
    arm(sql);
    return { ok: true, attachment: apiAttachment(readAttachment(sql, id)!) };
  });
}

// ------------------------------------------------------------------ read, list, delete

/**
 * One attachment of the session, to its uploader or one who may read the session; anyone else gets
 * `attachment_not_found`. A deleted row is `attachment_deleted`, but for one tied to an event, which
 * stays readable as removed (design 022, 5.1).
 */
export function read(sql: Sql, p: Principal, sessionId: string, id: string): Reply<{ attachment: Attachment; objectSession: string }> {
  const r = readAttachment(sql, id);
  if (!r || r.session_id !== sessionId || !visibleTo(sql, p, r)) return notFound();
  if (r.state === "deleted" && !r.event_id) return deleted();
  return { ok: true, attachment: apiAttachment(r), objectSession: objectSessionOf(r) };
}

/**
 * The session's attachments, newest first: all of them to one who may read the session, else the
 * caller's own uploads. Deleted rows are left out, but for those tied to an event (design 022, 5.1).
 */
export function list(sql: Sql, p: Principal, sessionId: string): Reply<{ attachments: Attachment[] }> {
  const all = readsSession(sql, p, sessionId);
  const live = "(state != 'deleted' OR event_id IS NOT NULL)";
  const rows = all
    ? sql.exec<AttachmentRec>(`SELECT * FROM attachment WHERE session_id = ? AND ${live} ORDER BY created_at DESC, id DESC`, sessionId)
    : sql.exec<AttachmentRec>(`SELECT * FROM attachment WHERE session_id = ? AND by = ? AND ${live} ORDER BY created_at DESC, id DESC`, sessionId, byOf(p));
  return { ok: true, attachments: rows.map(apiAttachment) };
}

/**
 * Delete: its uploader, or a writer of the session. An attached one is refused; the object's delete is owed.
 * A row tied to an event is retracted instead (design 022, 5.1, 9): in any state, by a person who writes to
 * the session or by the platform (a deletion in Slack); it stays as a deleted row, and a second retract answers it.
 */
export function remove(sql: Sql, now: number, p: Principal, sessionId: string, id: string): Reply<Record<never, never>> {
  const r = readAttachment(sql, id);
  if (!r || r.session_id !== sessionId || !visibleTo(sql, p, r)) return notFound();
  if (r.event_id) return retract(sql, now, p, r);
  if (r.state === "deleted") return deleted();
  if (r.by !== byOf(p) && writesSession(sql, p, sessionId) !== "ok") return refusal("forbidden", 403, "Only its uploader or a writer of the session deletes an attachment.", { reason: "not_a_writer" });
  if (r.state === "attached") return inUse();
  return sql.transaction(() => {
    markDeleted(sql, now, r);
    arm(sql);
    return { ok: true };
  });
}

function retract(sql: Sql, now: number, p: Principal, r: AttachmentRec): Reply<Record<never, never>> {
  if (p.kind !== "platform" && !(isMember(p) && writesSession(sql, p, r.session_id) === "ok")) {
    return refusal("forbidden", 403, "Only a person who writes to the session removes a file shared in it.", { reason: "not_a_writer" });
  }
  if (r.state === "deleted") return { ok: true };
  return sql.transaction(() => {
    markDeleted(sql, now, r);
    arm(sql);
    return { ok: true };
  });
}

/** The rows copied from a Slack file or message, for a deletion there (design 022, 5.3); the index serves both. */
export function rowsOfSlack(sql: Sql, by: { fileId: string } | { messageTs: string }): AttachmentRec[] {
  return "fileId" in by
    ? sql.exec<AttachmentRec>("SELECT * FROM attachment WHERE slack_file_id = ?", by.fileId)
    : sql.exec<AttachmentRec>("SELECT * FROM attachment WHERE slack_message_ts = ?", by.messageTs);
}

// ------------------------------------------------------------------ reserve (a turn's attachments)

/**
 * A turn names these attachments (section 6, D5): each must be stored, of this session, uploaded by
 * the caller or by a writer of the session; `p` must write to the session when Org holds it. A
 * `ready` one becomes `attached` to this turn; one already attached stays with its first turn, and
 * this turn carries it as well. So a turn that is then not accepted leaves nothing to undo: its
 * attachments can be sent again, and those of a session that never comes to be are swept.
 * Answers what the turn carries, in the order given.
 */
export function reserve(sql: Sql, now: number, p: Principal, sessionId: string, turnId: string, messageId: string | null, ids: string[]): Reply<{ attachments: AttachmentMeta[] }> {
  if (p.kind === "platform") return refusal("forbidden", 403);
  const s = readSession(sql, sessionId);
  const access = s ? accessOf(sql, sessionId) : null;
  switch (writesSession(sql, p, sessionId)) {
    case "none":
      if (!isMember(p)) return refusal("session_not_found", 404, "No such session.");
      break;
    case "not_found":
      return refusal("session_not_found", 404, "No such session.");
    case "forbidden":
      return refusal("forbidden", 403, "You may not write to this session.", { reason: "not_a_writer" });
  }
  // Every row is judged before any is written: a refusal returned from the transaction would not undo it.
  const rows: AttachmentRec[] = [];
  for (const id of new Set(ids)) {
    const r = readAttachment(sql, id);
    if (!r || r.session_id !== sessionId || !visibleTo(sql, p, r)) return notFound(id);
    if (r.state === "deleted") return deleted(id);
    if (r.state === "failed") return failed(id);
    if (r.state === "uploading") return refusal("attachment_not_ready", 409, "The attachment is still uploading.", { attachmentId: id });
    if (r.by !== byOf(p) && !(s && access && uploaderWrites(s, access, r.by))) return notFound(id);
    rows.push(r);
  }
  return sql.transaction(() => {
    for (const r of rows) {
      if (r.state === "ready") sql.exec("UPDATE attachment SET state = 'attached', turn_id = ?, message_id = ?, state_at = ? WHERE id = ?", turnId, messageId, now, r.id);
    }
    arm(sql);
    return { ok: true, attachments: rows.map(metaOf) };
  });
}

// ------------------------------------------------------------------ sent elsewhere (work 182)

/**
 * A message sent elsewhere names the files of its draft (`say`): each must be the caller's own, of the
 * thread it was written in, stored and not yet sent. They become `attached`, to no turn, so they are not
 * taken out or sent again while their message finds where it goes; `move` takes them there. A refusal
 * names the first that is not so.
 */
export function claim(sql: Sql, now: number, p: Principal, sessionId: string, ids: string[]): Reply<{ attachments: AttachmentMeta[] }> {
  const rows: AttachmentRec[] = [];
  for (const id of new Set(ids)) {
    const r = typeof id === "string" ? readAttachment(sql, id) : null;
    if (!r || r.session_id !== sessionId || r.by !== byOf(p) || r.event_id) return notFound(typeof id === "string" ? id : undefined);
    if (r.state === "deleted") return deleted(id);
    if (r.state === "failed") return failed(id);
    if (r.state === "uploading") return refusal("attachment_not_ready", 409, "The attachment is still uploading.", { attachmentId: id });
    if (r.state === "attached") return inUse(id);
    rows.push(r);
  }
  for (const r of rows) sql.exec("UPDATE attachment SET state = 'attached', turn_id = NULL, message_id = NULL, state_at = ? WHERE id = ?", now, r.id);
  return { ok: true, attachments: rows.map(metaOf) };
}

/**
 * The files of a message sent elsewhere go with it to the session it was delivered to, as attached to
 * `turnId` there: the rows move, their objects stay where they were uploaded (`object_session`). Those
 * gone meanwhile (their session removed) are left out. Answers what the turn carries, in the order given.
 */
export function move(sql: Sql, now: number, ids: string[], toSession: string, turnId: string): AttachmentMeta[] {
  const out: AttachmentMeta[] = [];
  for (const id of ids) {
    const r = readAttachment(sql, id);
    if (!r || r.state !== "attached" || r.event_id) continue;
    sql.exec(
      "UPDATE attachment SET object_session = COALESCE(object_session, session_id), session_id = ?, turn_id = ?, message_id = NULL, state_at = ? WHERE id = ?",
      toSession,
      turnId,
      now,
      id,
    );
    out.push(metaOf(r));
  }
  arm(sql);
  return out;
}

// ------------------------------------------------------------------ the sweep, a session's removal

/**
 * The sweep (section 3, 8): an `uploading` row older than a day, and a `ready` or `attached` row
 * of a session Org never came to hold older than a day, are deleted (their objects' deletes owed);
 * a `deleted` row's object is deleted a second time once no upload can land, and the row is
 * dropped past its keep. A row tied to an event lasts as its session does (design 022, 5.1):
 * unfinished, it becomes `failed` (its object's delete owed, and a second once no upload can land), and deleted, it stays until its session
 * is gone. A failed row's object is deleted a second time as a deleted row's is. Re-arms itself for the next row due.
 */
export function sweep(sql: Sql, now: number): { swept: number; dropped: number } {
  return sql.transaction(() => {
    const due = sql.exec<AttachmentRec>(
      `SELECT * FROM attachment WHERE (state = 'uploading' AND state_at <= ?)
         OR (state IN ('ready', 'attached') AND state_at <= ? AND NOT EXISTS (SELECT 1 FROM session WHERE id = attachment.session_id))`,
      now - ATTACHMENT_UPLOADING_TTL_MS,
      now - ATTACHMENT_ORPHAN_TTL_MS,
    );
    for (const r of due) {
      if (r.event_id && r.state === "uploading") {
        // A replayed PUT signs a fresh URL without moving state_at, so one may still land: a second delete is owed, as for `fail`.
        sql.exec("UPDATE attachment SET state = 'failed', note = ?, state_at = ?, purge_at = ? WHERE id = ?", "The upload did not finish.", now, now + ATTACHMENT_LATE_UPLOAD_MS, r.id);
        oweDelete(sql, r);
      } else markDeleted(sql, now, r);
    }
    // A deleted or failed row's second delete: whatever a still-valid upload URL stored after the first.
    for (const r of sql.exec<AttachmentRec>("UPDATE attachment SET purge_at = NULL WHERE state IN ('deleted', 'failed') AND purge_at <= ? RETURNING *", now)) oweDelete(sql, r);
    const dropped = sql.exec<{ id: string }>(`DELETE FROM attachment WHERE state = 'deleted' AND ${DROPPABLE} AND state_at <= ? RETURNING id`, now - ATTACHMENT_DELETED_KEEP_MS).length;
    arm(sql);
    return { swept: due.length, dropped };
  });
}

/**
 * The session is being removed: its objects go as one owed call, and its rows with it (a later
 * reference is `attachment_not_found`, as the session is), but for one an upload may still land
 * for (`uploading`, a recent `ready`, `attached` or `failed` row, or one whose second delete is
 * still owed), which stays as a deleted row until its second delete and is then dropped past its
 * keep, tied to an event or not (the sweep's DROPPABLE).
 */
export function removeForSession(sql: Sql, now: number, sessionId: string): void {
  const late = now - ATTACHMENT_LATE_UPLOAD_MS;
  // Files sent elsewhere (`move`): those moved in have their objects under another prefix, deleted one by one;
  // while one moved out still lives, this prefix holds its object, so this session's own are deleted one by one too.
  const movedIn = sql.exec<AttachmentRec>("SELECT * FROM attachment WHERE session_id = ? AND object_session IS NOT NULL AND object_session != session_id AND state != 'deleted'", sessionId);
  const movedOut = sql.exec("SELECT 1 FROM attachment WHERE object_session = ? AND session_id != ? AND state != 'deleted' LIMIT 1", sessionId, sessionId).length > 0;
  const rows = sql.exec<AttachmentRec>(
    "DELETE FROM attachment WHERE session_id = ? AND NOT (state = 'uploading' OR (state != 'deleted' AND state_at > ?) OR purge_at IS NOT NULL) RETURNING *",
    sessionId,
    late,
  );
  for (const r of rows) owed.drop(sql, { key: `attachment:${r.id}` });
  for (const r of movedIn) oweDelete(sql, r);
  if (movedOut) for (const r of rows) if (objectSessionOf(r) === sessionId && r.state !== "deleted") oweDelete(sql, r);
  for (const r of sql.exec<AttachmentRec>("SELECT * FROM attachment WHERE session_id = ? AND state != 'deleted'", sessionId)) {
    sql.exec("UPDATE attachment SET state = 'deleted', state_at = ?, turn_id = NULL, message_id = NULL, purge_at = ? WHERE id = ?", now, now + ATTACHMENT_LATE_UPLOAD_MS, r.id);
    if (movedOut && objectSessionOf(r) === sessionId) oweDelete(sql, r);
  }
  if (!movedOut) owed.add(sql, { group: `attachments:${sessionId}`, key: `attachments:${sessionId}`, call: "Attachments.removeAll", body: { sessionId } });
  arm(sql);
}

/** The sum of a session's counted attachments' bytes (tests, the quota). */
export const bytesOf = (sql: Sql, sessionId: string): number => sql.exec<{ b: number | null }>(`SELECT SUM(bytes) AS b FROM attachment WHERE session_id = ? AND ${COUNTED}`, sessionId)[0]?.b ?? 0;
