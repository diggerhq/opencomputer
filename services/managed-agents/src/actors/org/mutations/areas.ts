// The mutations of an area (design 025, section 8.4): `area.create`, `area.rename`, `area.hold`,
// `area.open`, `area.instruct`, `area.archive`, `area.restore`.
//
// An area is its owner's. Its session may rename it and rewrite its "held to" line until a person
// has set them. An area's session is made on first use (`ensureAreaSession`).

import type { Principal } from "../../../auth/principal.js";
import { crockfordId } from "../../../ids/crockford.js";
import { isSessionId, mintId } from "../../../ids/session-ids.js";
import { areaAudience, helpersOfArea, isAreaId, isWorkId, readArea, readWork, type AreaRec, type WorkRec } from "../area-records.js";
import { isPerson } from "../audience.js";
import { readSession } from "../records.js";
import { emptySummary } from "../summary.js";
import type { Tx } from "../tx.js";
import { isAreaSession, isMember, ownsArea, seesArea } from "../who-may.js";
import { closeHelper, lineOf, LINE_MAX, ownerFacts, withdrawAsks } from "./area-effects.js";
import { byFor } from "./args.js";
import { Changes } from "./changes.js";
import { applied, refuse, type MutationFn, type MutationRefusal } from "./outcome.js";
import type { MutationName } from "./table.js";
import { firstMachine } from "./track-agent.js";

export const AREA_NAME_MAX = 80;
export const INSTRUCTIONS_MAX = 20_000;

/** The area a caller names, when it may see it; else the refusal. */
export function areaFor(tx: Tx, p: Principal, areaId: unknown): AreaRec | MutationRefusal {
  if (!isAreaId(areaId)) return refuse("invalid_request", "areaId");
  const a = readArea(tx.sql, areaId);
  if (!a || !seesArea(tx.sql, p, a)) return refuse("not_found");
  return a;
}
export const isRefusal = (v: object): v is MutationRefusal => "ok" in v && (v as { ok: unknown }).ok === false;

/**
 * The area's session, made when it has none (025, section 8.4, "An area's session is made on first
 * use"): its owner's alone, named as the area, with no place and no first turn. Its id.
 */
export function ensureAreaSession(tx: Tx, a: AreaRec, o: { sid?: string; p: Principal; by: string; person?: { name: string | null; email: string | null } }): string {
  if (a.session_id !== null) return a.session_id;
  const id = o.sid ?? mintId("cs");
  const facts = ownerFacts(tx, a.owner, o.p, o.person);
  tx.addSession({
    id,
    owner: a.owner,
    ownerName: facts.name,
    ownerEmail: facts.email,
    origin: facts.origin,
    machine: firstMachine(tx),
    // As the session of an area copied from a track: its owner's, and never listed as a thread.
    role: "track",
    createdBy: o.by,
    title: a.name,
    titleBy: a.name_by,
    writers: [`user:${a.owner}`],
    summary: emptySummary({}, null),
    audience: areaAudience(a.owner),
  });
  tx.sql.exec("UPDATE area SET session_id = ? WHERE id = ?", id, a.id);
  tx.stamp("area", a.id);
  tx.start(id);
  tx.sendAccess(id);
  tx.owe({ group: id, call: "usage.created", body: { sessionId: id, createdAt: tx.now } });
  // The sessions of its work may now tell it.
  for (const w of tx.sql.exec<{ session_id: string }>("SELECT session_id FROM work WHERE area_id = ? AND ended_at IS NULL", a.id)) tx.sendAccess(w.session_id);
  return id;
}

const areaCreate: MutationFn = (tx, p, args) => {
  if (!isMember(p)) return refuse("not_found");
  const name = lineOf(args.name, AREA_NAME_MAX);
  if (name === null) return refuse("invalid_request", "name");
  const heldTo = args.heldTo === undefined || args.heldTo === null || args.heldTo === "" ? null : lineOf(args.heldTo, LINE_MAX);
  if (heldTo === null && typeof args.heldTo === "string" && args.heldTo !== "") return refuse("invalid_request", "heldTo");
  if (args.heldTo !== undefined && args.heldTo !== null && typeof args.heldTo !== "string") return refuse("invalid_request", "heldTo");
  const instructions = args.instructions ?? "";
  if (typeof instructions !== "string" || instructions.length > INSTRUCTIONS_MAX) return refuse("invalid_request", "instructions");
  if (args.areaId !== undefined && !isAreaId(args.areaId)) return refuse("invalid_request", "areaId");
  const moving = args.work ?? [];
  if (!Array.isArray(moving) || moving.length > 200 || !moving.every(isWorkId)) return refuse("invalid_request", "work");
  const id = (args.areaId as string | undefined) ?? crockfordId("ar");
  if (readArea(tx.sql, id)) return refuse("taken");
  const works: WorkRec[] = [];
  for (const wid of new Set(moving as string[])) {
    const w = readWork(tx.sql, wid);
    const from = w ? readArea(tx.sql, w.area_id) : null;
    if (!w || !from || from.owner !== p.subject) return refuse("not_found", "not_found", { work: wid });
    works.push(w);
  }
  const by = byFor(p, args);
  tx.sql.exec(
    "INSERT INTO area (id, owner, name, name_by, held_to, held_by, instructions, is_default, created_at, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)",
    id,
    p.subject,
    name,
    by,
    heldTo,
    heldTo === null ? null : by,
    instructions,
    tx.now,
    tx.version(),
    areaAudience(p.subject),
  );
  const ch = new Changes(tx, by);
  for (const w of works) ch.set("work", w.id, { area_id: id, placed_by: by });
  const op = ch.areaOp({ name: "area.create", args: { areaId: id, name, heldTo, work: works.map((w) => w.id) }, areaId: id, audience: areaAudience(p.subject), inverse: { archive: [id] }, person: true });
  return applied({ areaId: id, op });
};

/** `area.rename` and `area.hold`: the owner, or the area's session until a person has set the field. */
const lineSetter =
  (name: "area.rename" | "area.hold", column: "name" | "held_to", by_column: "name_by" | "held_by", arg: "name" | "heldTo", max: number): MutationFn =>
  (tx, p, args) => {
    const a = areaFor(tx, p, args.areaId);
    if (isRefusal(a)) return a;
    if (!(ownsArea(p, a) || isAreaSession(p, a))) return refuse("not_found");
    const empty = column === "held_to" && (args[arg] === "" || args[arg] === null);
    const value = empty ? null : lineOf(args[arg], max);
    if (value === null && !empty) return refuse("invalid_request", arg);
    if (p.kind === "agent" && isPerson(a[by_column])) return refuse("refused", "user_set");
    const by = byFor(p, args);
    const ch = new Changes(tx, by);
    ch.set("area", a.id, { [column]: value, [by_column]: by });
    // The area's session is named as its area.
    if (column === "name" && a.session_id !== null && readSession(tx.sql, a.session_id)) {
      tx.sql.exec("UPDATE session SET title = ?, title_by = ? WHERE id = ?", value, by, a.session_id);
      tx.stamp("session", a.session_id);
    }
    const op = ch.areaOp({ name, args: { areaId: a.id, [arg]: value }, areaId: a.id, sessionId: p.kind === "agent" ? a.session_id : null, audience: a.audience, person: p.kind !== "agent" });
    return applied({ op });
  };

const areaOpen: MutationFn = (tx, p, args, edge) => {
  const a = areaFor(tx, p, args.areaId);
  if (isRefusal(a)) return a;
  if (!ownsArea(p, a)) return refuse("not_found");
  if (a.session_id !== null) return applied({ sessionId: a.session_id, created: false });
  if (a.archived_at !== null) return refuse("refused", "archived");
  if (args.sid !== undefined && args.sid !== null) {
    if (!isSessionId(args.sid)) return refuse("invalid_request", "sid");
    if (readSession(tx.sql, args.sid)) return refuse("taken");
  }
  const sessionId = ensureAreaSession(tx, a, { sid: (args.sid as string | undefined) ?? undefined, p, by: byFor(p, args), person: edge.person });
  return applied({ sessionId, created: true });
};

const areaInstruct: MutationFn = (tx, p, args) => {
  const a = areaFor(tx, p, args.areaId);
  if (isRefusal(a)) return a;
  if (!ownsArea(p, a)) return refuse("not_found");
  const { instructions } = args;
  if (typeof instructions !== "string" || instructions.length > INSTRUCTIONS_MAX) return refuse("invalid_request", "instructions");
  const ch = new Changes(tx, byFor(p, args));
  ch.set("area", a.id, { instructions });
  // The first lines only: the op is a line in the feed, not a copy of the text.
  const op = ch.areaOp({ name: "area.instruct", args: { areaId: a.id, chars: instructions.length }, areaId: a.id, audience: a.audience, person: true });
  return applied({ op });
};

const areaArchive: MutationFn = (tx, p, args) => {
  const a = areaFor(tx, p, args.areaId);
  if (isRefusal(a)) return a;
  if (!ownsArea(p, a)) return refuse("not_found");
  if (a.is_default === 1) return refuse("refused", "default");
  if (a.archived_at !== null) return applied();
  const open = tx.sql.exec<{ id: string }>("SELECT id FROM work WHERE area_id = ? AND ended_at IS NULL AND finished_at IS NULL AND lapsed_at IS NULL LIMIT 20", a.id);
  if (open.length > 0) return refuse("refused", "open_work", { work: open.map((w) => w.id) });
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  ch.set("area", a.id, { archived_at: tx.now });
  if (a.session_id !== null) {
    for (const h of helpersOfArea(tx.sql, a.session_id)) closeHelper(tx, h);
    const s = readSession(tx.sql, a.session_id);
    if (s) tx.stamp("session", s.id);
  }
  withdrawAsks(tx, "area_id = ?", [a.id], by);
  const op = ch.areaOp({ name: "area.archive", args: { areaId: a.id }, areaId: a.id, audience: a.audience, person: true });
  return applied({ op });
};

const areaRestore: MutationFn = (tx, p, args) => {
  const a = areaFor(tx, p, args.areaId);
  if (isRefusal(a)) return a;
  if (!ownsArea(p, a)) return refuse("not_found");
  if (a.is_default === 1) return refuse("refused", "default");
  if (a.archived_at === null) return applied();
  const ch = new Changes(tx, byFor(p, args));
  ch.set("area", a.id, { archived_at: null });
  if (a.session_id !== null && readSession(tx.sql, a.session_id)) tx.stamp("session", a.session_id);
  const op = ch.areaOp({ name: "area.restore", args: { areaId: a.id }, areaId: a.id, audience: a.audience, person: true });
  return applied({ op });
};

export const AREA_MUTATIONS = {
  "area.create": areaCreate,
  "area.rename": lineSetter("area.rename", "name", "name_by", "name", AREA_NAME_MAX),
  "area.hold": lineSetter("area.hold", "held_to", "held_by", "heldTo", LINE_MAX),
  "area.open": areaOpen,
  "area.instruct": areaInstruct,
  "area.archive": areaArchive,
  "area.restore": areaRestore,
} satisfies Partial<Record<MutationName, MutationFn>>;
