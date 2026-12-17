// `notes.save` and `seen.set` (design 025, section 8.4).
//
// An area's notes are one text with a revision; a save names the revision it was made from
// (`baseRev`) and another revision since is `conflict`. Their `spans` mark the lines a person wrote
// (doc.ts): an agent's save that would change those lines is not applied; it becomes an ask whose
// answer applies it. An area with no `notes` row has revision 0 and no text.
//
// `seen` is a member's own mark on an area or a piece of work: when they last looked (`at`), and the
// look before that (`prev_at`), which is what "new since you were last here" counts from.

import { crockfordId } from "../../../ids/crockford.js";
import { areaAudience, isAreaId, isAskId, isWorkId, readArea, readWork, standingOf, type AreaRec } from "../area-records.js";
import { SEEN_VISIT_MS } from "../limits.js";
import { parse } from "../parse-json.js";
import { readSession } from "../records.js";
import type { Tx } from "../tx.js";
import { isMember, ownsArea, seesWork } from "../who-may.js";
import { occurAsk, withdrawAsks } from "./area-effects.js";
import { byFor } from "./args.js";
import { Changes } from "./changes.js";
import { relocate, validSpans, type Span } from "./doc.js";
import { applied, refuse, refuseKeeping, type MutationFn } from "./outcome.js";
import type { MutationName } from "./table.js";

export const NOTES_MAX = 200_000;
export type NotesRec = { rev: number; text: string; spans: string };

/** An area's notes as stored; revision 0 and no text when it has none yet. */
export const readNotes = (tx: Pick<Tx, "sql">, areaId: string): NotesRec => tx.sql.exec<NotesRec>("SELECT rev, text, spans FROM notes WHERE area_id = ?", areaId)[0] ?? { rev: 0, text: "", spans: "[]" };

/** Write an area's notes as a new revision. The revision. */
export function writeNotes(tx: Tx, a: Pick<AreaRec, "id" | "owner">, text: string, spans: Span[] | string, by: string): number {
  const rev = readNotes(tx, a.id).rev + 1;
  tx.sql.exec("INSERT OR REPLACE INTO notes (area_id, rev, text, spans, version, audience) VALUES (?, ?, ?, ?, ?, ?)", a.id, rev, text, typeof spans === "string" ? spans : JSON.stringify(spans), tx.version(), areaAudience(a.owner));
  tx.sql.exec("INSERT OR REPLACE INTO notes_rev (area_id, rev, by, at, text) VALUES (?, ?, ?, ?, ?)", a.id, rev, by, tx.now, text);
  return rev;
}

const lineCount = (text: string): number => (text === "" ? 0 : text.split("\n").length);

const notesSave: MutationFn = (tx, p, args) => {
  const { areaId, baseRev, text } = args;
  if (!isAreaId(areaId)) return refuse("invalid_request", "areaId");
  if (!Number.isInteger(baseRev) || (baseRev as number) < 0) return refuse("invalid_request", "baseRev");
  if (typeof text !== "string" || text.length > NOTES_MAX) return refuse("invalid_request", "text");
  const a = readArea(tx.sql, areaId);
  if (!a) return refuse("not_found");
  // Its owner; its session; a session of work in it.
  const caller = p.kind === "agent" && p.session !== undefined ? readSession(tx.sql, p.session) : null;
  const st = caller ? standingOf(tx.sql, caller) : null;
  if (!(ownsArea(p, a) || (st !== null && st.area?.id === a.id))) return refuse("not_found");
  const notes = readNotes(tx, a.id);
  if (baseRev !== notes.rev) return refuse("conflict", "conflict", { rev: notes.rev, text: notes.text });
  const by = byFor(p, args);
  const old = parse<Span[]>(notes.spans, []);

  let spans: Span[];
  if (p.kind === "agent") {
    const moved = relocate(notes.text, old, text);
    if (!moved.kept) {
      // Lines a person wrote would change: the person is asked, and their answer is this save.
      const askId = isAskId(args.askId) ? args.askId : crockfordId("ask");
      const key = `notes:${a.id}`;
      const session = caller!;
      const work = st!.work;
      return refuseKeeping("refused", "asked", { askId }, (k) => {
        withdrawAsks(k, "session_id = ? AND cause_key = ?", [session.id, key], by);
        const options = [
          { id: "apply", label: "Apply the change", apply: { name: "notes.save", args: { areaId: a.id, baseRev: notes.rev, text, spans: moved.spans } } },
          { id: "leave", label: "Leave the notes as they are" },
        ];
        const audience = work ? work.audience : areaAudience(a.owner);
        k.sql.exec(
          `INSERT INTO ask (id, work_id, area_id, session_id, for_member, by, source, kind, cause_key, line, why, options, recommend, state, opened_at, version, audience)
           VALUES (?, ?, ?, ?, ?, ?, 'agent', 'choose', ?, ?, ?, ?, 'apply', 'open', ?, ?, ?)`,
          askId,
          work ? work.id : null,
          work ? null : a.id,
          session.id,
          a.owner,
          by,
          key,
          `Change lines you wrote in the notes of "${a.name}"?`.slice(0, 200),
          "The save rewrites lines a person wrote, so it waits for you. Nothing has changed.",
          JSON.stringify(options),
          k.now,
          k.version(),
          audience,
        );
        occurAsk(k, { id: askId, session_id: session.id, work_id: work ? work.id : null, area_id: work ? null : a.id, audience }, "open", by);
      });
    }
    spans = moved.spans;
  } else if (args.spans === undefined || args.spans === null) {
    // No spans sent: what a person wrote before stays marked where it still stands.
    spans = relocate(notes.text, old, text).spans;
  } else {
    if (!validSpans(args.spans, lineCount(text))) return refuse("invalid_request", "spans");
    spans = args.spans;
  }

  const rev = writeNotes(tx, a, text, spans, by);
  const ch = new Changes(tx, by);
  const op = ch.areaOp({
    name: "notes.save",
    args: { areaId: a.id, rev, chars: text.length },
    areaId: a.id,
    sessionId: caller?.id ?? null,
    workId: st?.work?.id ?? null,
    audience: areaAudience(a.owner),
    inverse: { notes: { areaId: a.id, text: notes.text, spans: notes.spans } },
    person: p.kind !== "agent",
  });
  return applied({ rev, op });
};

const seenSet: MutationFn = (tx, p, args) => {
  const { subject } = args;
  if (!isMember(p)) return refuse("not_found");
  if (args.all !== undefined && args.all !== null && typeof args.all !== "boolean") return refuse("invalid_request", "all");
  if (isAreaId(subject)) {
    const a = readArea(tx.sql, subject);
    if (!a || a.owner !== p.subject) return refuse("not_found");
  } else if (isWorkId(subject)) {
    const w = readWork(tx.sql, subject);
    if (!w || !seesWork(tx.sql, p, w)) return refuse("not_found");
  } else return refuse("invalid_request", "subject");
  const had = tx.sql.exec<{ at: number; prev_at: number | null }>("SELECT at, prev_at FROM seen WHERE member = ? AND subject = ?", p.subject, subject)[0];
  // A look within the same visit keeps what the visit started from; `all`: nothing is new any more.
  const prev = args.all === true ? tx.now : !had ? null : tx.now - had.at < SEEN_VISIT_MS ? had.prev_at : had.at;
  tx.sql.exec("INSERT OR REPLACE INTO seen (member, subject, at, prev_at, version, audience) VALUES (?, ?, ?, ?, ?, ?)", p.subject, subject, tx.now, prev, tx.version(), areaAudience(p.subject));
  return applied({ at: new Date(tx.now).toISOString(), prevAt: prev === null ? null : new Date(prev).toISOString() });
};

export const NOTES_MUTATIONS = {
  "notes.save": notesSave,
  "seen.set": seenSet,
} satisfies Partial<Record<MutationName, MutationFn>>;
