// The digest a wake of areas and work carries (design 025, section 8.6, "The digest"): the text of
// the turn a debounced wake becomes. Built from the rows when it is sent, not when the occurrences
// were written, so it states what is true now.
//
// Invariants:
// - Anything an agent or a person wrote is in a `data_` block, cut at 2 000 characters; Org writes
//   the label outside the block, so text inside cannot forge it. Names and lines Org's own sentences
//   quote are on one line, in double quotes.
// - At most `DIGEST_SUBJECTS_MAX` work and session entries and `DIGEST_CHARS_MAX` characters; what
//   does not fit is counted in the last line.

import type { Sql } from "../../durable/sql.js";
import { stateOfWork } from "./area-reads.js";
import { AREA_KINDS, HELPER_KINDS } from "./area-wake.js";
import { readAsk, readWork, sessionsOfWork, standingOf, titleOfWork } from "./area-records.js";
import { DIGEST_CHARS_MAX, DIGEST_SUBJECTS_MAX } from "./limits.js";
import { readSession, type SessionRec } from "./records.js";
import { summaryOf, working } from "./summary.js";
import { nameOf, toldText } from "./tell.js";
import { labelled, quotedLine } from "./wrap.js";

interface Occ {
  n: number;
  key: string;
  kind: string;
  session_id: string | null;
  work_id: string | null;
  area_id: string | null;
  ask_id: string | null;
  by: string | null;
  at: number;
}

/** A person's name as Org last saw it; `fallback` when it never did. */
export function personName(sql: Sql, by: string | null, fallback = "The person"): string {
  if (by === "platform" || (by ?? "").startsWith("rule:")) return "the platform";
  const id = (by ?? "").startsWith("user:") ? by!.slice("user:".length) : by;
  if (!id) return fallback;
  return sql.exec<{ n: string | null }>("SELECT owner_name AS n FROM session WHERE owner = ? AND owner_name IS NOT NULL ORDER BY created_at DESC LIMIT 1", id)[0]?.n ?? fallback;
}

/** How a helper is, in a word, for its parent. */
function helperIs(s: SessionRec, stalled: boolean): string {
  const summary = summaryOf(s);
  if (summary.asks.some((a) => a.status === "open")) return "needs an answer";
  if (working(summary)) return stalled ? "stalled" : "working";
  if (summary.lastTurn?.status === "failed") return "failed";
  return "idle";
}

/**
 * What woke `target` (occurrences `fromN` to `toN`). Null when `target` is no session of areas and
 * work: then the digest of tracks and threads is its (work.ts).
 */
export function areaDigest(sql: Sql, now: number, target: string, fromN: number, toN: number): string | null {
  const t = readSession(sql, target);
  if (!t) return null;
  const st = standingOf(sql, t);
  if (st.part === "none" || (st.part === "helper" && st.area === null && st.work === null)) return null;
  const owner = st.area?.owner ?? t.owner;
  const occurrences = sql.exec<Occ>("SELECT n, key, kind, session_id, work_id, area_id, ask_id, by, at FROM occurrence WHERE n >= ? AND n <= ? ORDER BY n", fromN, toN);

  const works = new Map<string, Set<string>>();
  const helpers = new Map<string, { kinds: Set<string>; told: string[]; said: boolean; stalled: boolean }>();
  const rest: string[] = [];
  let since = Number.MAX_SAFE_INTEGER;
  const add = (workId: string | null, kind: string): void => {
    if (!workId) return;
    const kinds = works.get(workId) ?? new Set<string>();
    kinds.add(kind);
    works.set(workId, kinds);
  };
  const mine = st.work ? new Set(sessionsOfWork(sql, st.work).map((s) => s.id)) : new Set<string>();

  for (const o of occurrences) {
    since = Math.min(since, o.at);
    if (o.by === `agent:${target}`) continue;
    if (HELPER_KINDS.has(o.kind)) {
      const s = o.session_id ? readSession(sql, o.session_id) : null;
      if (!s || s.parent_session !== target) continue;
      if (o.kind === "message.received" && !(o.by ?? "").startsWith("user:")) continue;
      const h = helpers.get(s.id) ?? { kinds: new Set<string>(), told: [], said: false, stalled: false };
      h.kinds.add(o.kind);
      if (o.kind === "message.received") h.said = true;
      if (o.kind === "session.stalled") h.stalled = true;
      if (o.kind === "session.told") {
        const head = `${target}:tell:${s.id}:`;
        const text = o.key.startsWith(head) ? toldText(sql, s.id, o.key.slice(head.length)) : null;
        if (text !== null) h.told.push(text);
      }
      helpers.set(s.id, h);
    } else if (o.kind === "result.changed") {
      if (st.part === "work" && o.session_id !== null && mine.has(o.session_id)) add(st.work.id, o.kind);
    } else if (o.kind === "ask.withdrawn") {
      const ask = o.ask_id ? readAsk(sql, o.ask_id) : null;
      if (ask && ask.source === "agent" && ask.session_id === target && ask.state === "withdrawn") rest.push(`Ask ${quotedLine(ask.line)} was withdrawn by ${personName(sql, o.by, "the person")}.`);
    } else if (o.kind === "ask.raised") {
      const ask = o.ask_id ? readAsk(sql, o.ask_id) : null;
      const w = ask?.work_id ? readWork(sql, ask.work_id) : null;
      if (ask && w && ask.source === "product" && ask.state === "open" && st.part === "area" && w.area_id === st.area.id) rest.push(`Product ask on work ${w.id} ${quotedLine(titleOfWork(w))}: ${quotedLine(ask.line)}.`);
    } else if (o.kind === "area.quiet") {
      if (st.part === "area" && o.area_id === st.area.id) rest.push(`Area ${quotedLine(st.area.name)}: nothing has been active for 21 days.`);
    } else if (AREA_KINDS.has(o.kind)) {
      // The work's area now, not when it happened: work moved on since is no longer this area's.
      const w = o.work_id ? readWork(sql, o.work_id) : null;
      if (w && st.part === "area" && w.area_id === st.area.id) add(w.id, o.kind);
    }
  }

  const entries: string[] = [];
  for (const [id, kinds] of works) {
    const w = readWork(sql, id);
    if (!w) continue;
    const lines = [`Work ${w.id} ${quotedLine(titleOfWork(w))} is ${stateOfWork(sql, now, w, owner)}: ${[...kinds].join(", ")}.`];
    if (w.stands) lines.push(labelled("Where it stands", w.stands));
    if (w.finished_at !== null && w.finish_line) lines.push(labelled("Finished", w.finish_line));
    entries.push(lines.join("\n"));
  }
  for (const [id, h] of helpers) {
    const s = readSession(sql, id);
    if (!s) continue;
    const summary = summaryOf(s);
    const last = summary.lastText ?? summary.lastTurn?.text ?? null;
    const flag = /^\s*(BLOCKED|FAILED):/.exec(last ?? "")?.[1];
    const lines = [`Session ${s.id} ${quotedLine(nameOf(s, standingOf(sql, s)) ?? "Untitled")} is ${helperIs(s, h.stalled)}${flag ? `, ${flag}` : ""}: ${[...h.kinds].join(", ")}.`];
    if (last) lines.push(labelled("Its last words", last));
    if (h.said && summary.lastExchange?.input) lines.push(labelled(`${personName(sql, summary.lastExchange.by)} said to it`, summary.lastExchange.input));
    for (const text of h.told) lines.push(labelled("It told you", text));
    entries.push(lines.join("\n"));
  }

  const out: string[] = [];
  let chars = 0;
  let left = 0;
  entries.forEach((entry, i) => {
    if (i >= DIGEST_SUBJECTS_MAX || chars + entry.length > DIGEST_CHARS_MAX) left += 1;
    else {
      out.push(entry);
      chars += entry.length + 1;
    }
  });
  for (const line of rest) {
    if (chars + line.length > DIGEST_CHARS_MAX) left += 1;
    else {
      out.push(line);
      chars += line.length + 1;
    }
  }

  // What a person did meanwhile in the area (an area's session) or on the work (a work's session), and their standing preferences.
  if (out.length > 0 && st.part !== "helper") {
    const scope = st.part === "area" ? { sql: "area_id = ?", id: st.area.id } : { sql: "work_id = ?", id: st.work.id };
    const from = since === Number.MAX_SAFE_INTEGER ? 0 : since;
    for (const op of sql.exec<{ by: string; name: string; args: string }>(`SELECT by, name, args FROM op WHERE ${scope.sql} AND by LIKE 'user:%' AND at >= ? ORDER BY at LIMIT 50`, scope.id, from)) {
      const line = `${personName(sql, op.by)} did ${op.name} ${op.args.replace(/\s+/g, " ").slice(0, 300)}.`;
      if (chars + line.length > DIGEST_CHARS_MAX) break;
      out.push(line);
      chars += line.length + 1;
    }
    for (const pref of sql.exec<{ key: string; value: string }>("SELECT key, value FROM pref WHERE member = ? AND key LIKE 'agent.%' ORDER BY key", owner)) {
      const line = labelled(`${personName(sql, owner)}'s preference ${pref.key}`, pref.value);
      if (chars + line.length > DIGEST_CHARS_MAX) break;
      out.push(line);
      chars += line.length + 1;
    }
  }
  if (left > 0) out.push(`…and ${left} more changed. Call list_work to see them.`);
  return out.length > 0 ? out.join("\n") : "Nothing changed.";
}
