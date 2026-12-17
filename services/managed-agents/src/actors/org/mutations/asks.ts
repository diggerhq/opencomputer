// The mutations of an ask (design 025, section 8.4): `ask.open`, `ask.answer`, `ask.withdraw`.
//
// An ask is a decision or a thing an agent needs from the person its area belongs to. `choose` has 2
// to 4 options and a recommendation; an option may carry a mutation (`apply`) that the answer runs as
// the person. `provide` asks for text or a file. The product's own asks (kind `attention`, raised by
// the follow alarm, follow.ts) are answered here too: their options are actions.
//
// An ask has four states: open, answered, withdrawn, void (an answer whose `apply` was refused).

import type { Principal } from "../../../auth/principal.js";
import { crockfordId } from "../../../ids/crockford.js";
import { areaAudience, areaOfSession, isAskId, readArea, readAsk, readWork, workOfSession, type AreaRec, type AskRec, type WorkRec } from "../area-records.js";
import { ASKS_OPEN_MAX } from "../limits.js";
import { parse } from "../parse-json.js";
import { readSession } from "../records.js";
import type { Tx } from "../tx.js";
import { isMember, visible } from "../who-may.js";
import { lineOf, occurAsk, orgOf, oweTurn, personPrincipal, waitHappened, WHY_MAX, withdrawAsk } from "./area-effects.js";
import { byFor } from "./args.js";
import { Changes } from "./changes.js";
import { applied, refuse, type MutationFn, type MutationOutcome } from "./outcome.js";
import { dispatch, rehearse } from "./registry.js";
import { APPLY_NAMES, type ApplyName, type AskOption, type MutationName } from "./table.js";

export const ANSWER_MAX = 20_000;
export const TOO_MANY_OPEN = "5 asks from this work are already waiting on the person. Decide what is cheap to revisit and record it with decided; ask the rest when one closes.";
export const HEAR_TEXT = (time: string): string => `You said the person would hear by ${time}. Report now, or report a new time.`;
export const CONTINUE_TEXT = "Continue from where the last turn stopped.";

type StoredOption = AskOption & { detail?: string };

/** An ask's options as stored. */
export const optionsOf = (a: Pick<AskRec, "options">): StoredOption[] => parse<StoredOption[]>(a.options, []);

/** The options an agent gave, checked: 2 to 4, each an id, a label, and at most a detail and an `apply`. */
function optionsFrom(v: unknown): StoredOption[] | null {
  if (!Array.isArray(v) || v.length < 2 || v.length > 4) return null;
  const out: StoredOption[] = [];
  for (const o of v as Record<string, unknown>[]) {
    if (typeof o !== "object" || o === null) return null;
    if (typeof o.id !== "string" || !/^[0-9A-Za-z_-]{1,40}$/.test(o.id) || out.some((x) => x.id === o.id)) return null;
    const label = lineOf(o.label);
    if (label === null) return null;
    const detail = o.detail === undefined || o.detail === null || o.detail === "" ? undefined : lineOf(o.detail, 1000);
    if (detail === null) return null;
    let apply: StoredOption["apply"];
    if (o.apply !== undefined && o.apply !== null) {
      const a = o.apply as { name?: unknown; args?: unknown };
      if (typeof a !== "object" || !APPLY_NAMES.includes(a.name as ApplyName)) return null;
      if (a.args !== undefined && (typeof a.args !== "object" || a.args === null || Array.isArray(a.args))) return null;
      if (JSON.stringify(a.args ?? {}).length > 250_000) return null;
      apply = { name: a.name as ApplyName, args: (a.args as Record<string, unknown> | undefined) ?? {} };
    }
    out.push({ id: o.id, label, ...(detail ? { detail } : {}), ...(apply ? { apply } : {}) });
  }
  return out;
}

/** An `apply` as it will run: the work it is about filled in where its mutation names one and the agent did not. */
function applyArgs(name: ApplyName, args: Record<string, unknown>, w: WorkRec | null): Record<string, unknown> {
  if ((name === "work.end" || name === "work.move") && args.workId === undefined && w) return { ...args, workId: w.id };
  return args;
}

const askOpen: MutationFn = (tx, p, args, edge) => {
  if (args.askId !== undefined && args.askId !== null && !isAskId(args.askId)) return refuse("invalid_request", "askId");
  if (args.kind !== "choose" && args.kind !== "provide") return refuse("invalid_request", "kind");
  const line = lineOf(args.line);
  if (line === null) return refuse("invalid_request", "line");
  const why = lineOf(args.why, WHY_MAX);
  if (why === null) return refuse("invalid_request", "why");

  // What it is about: the caller's own work, or the caller's own area.
  let w: WorkRec | null = null;
  let area: AreaRec | null = null;
  let sessionId: string;
  if (p.kind === "agent") {
    if (p.session === undefined) return refuse("not_found");
    w = workOfSession(tx.sql, p.session);
    area = w ? null : areaOfSession(tx.sql, p.session);
    if (!w && !area) return refuse("not_found");
    if ((args.workId !== undefined && args.workId !== null && args.workId !== w?.id) || (args.areaId !== undefined && args.areaId !== null && args.areaId !== (area?.id ?? w?.area_id))) return refuse("not_found");
    sessionId = p.session;
  } else if (p.kind === "platform") {
    w = typeof args.workId === "string" ? readWork(tx.sql, args.workId) : null;
    area = w ? null : typeof args.areaId === "string" ? readArea(tx.sql, args.areaId) : null;
    if (!w && !(area && area.session_id !== null)) return refuse("not_found");
    sessionId = w ? w.session_id : area!.session_id!;
  } else return refuse("not_found");
  const home = w ? readArea(tx.sql, w.area_id) : area;
  if (!home) return refuse("not_found");
  if (w?.ended_at != null) return refuse("refused", "ended");
  if (w?.finished_at != null) return refuse("refused", "finished");
  if (area && area.archived_at !== null) return refuse("refused", "archived");

  let options: StoredOption[] = [];
  let accepts: "text" | "file" | null = null;
  let recommend: string | null = null;
  if (args.kind === "choose") {
    const given = optionsFrom(args.options);
    if (given === null) return refuse("invalid_request", "options");
    options = given.map((o) => (o.apply ? { ...o, apply: { name: o.apply.name, args: applyArgs(o.apply.name, o.apply.args, w) } } : o));
    if (typeof args.recommend !== "string" || !options.some((o) => o.id === args.recommend)) return refuse("refused", "no_recommendation");
    recommend = args.recommend;
    // An option's mutation is checked now, as the person who would answer, with nothing written.
    const person = personPrincipal(orgOf(tx), home.owner);
    for (const o of options) {
      if (!o.apply) continue;
      const was = tx.causeAsk;
      tx.causeAsk = "rehearsal";
      const would = rehearse(tx, person, o.apply.name, o.apply.args, edge);
      tx.causeAsk = was;
      if (!would.ok) return refuse("invalid_request", "apply", { option: o.id, refusal: { code: would.code, reason: would.reason } });
    }
  } else {
    if (args.options !== undefined && args.options !== null && !(Array.isArray(args.options) && args.options.length === 0)) return refuse("invalid_request", "options");
    if (args.accepts !== undefined && args.accepts !== null && args.accepts !== "text" && args.accepts !== "file") return refuse("invalid_request", "accepts");
    accepts = (args.accepts as "text" | "file" | undefined) ?? "text";
    if (args.recommend !== undefined && args.recommend !== null) {
      if (typeof args.recommend !== "string" || args.recommend.length > 1000) return refuse("invalid_request", "recommend");
      recommend = args.recommend;
    }
  }

  const open = tx.sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM ask WHERE state = 'open' AND source = 'agent' AND ${w ? "work_id = ?" : "session_id = ?"}`, w ? w.id : sessionId)[0]!.c;
  if (open >= ASKS_OPEN_MAX) return refuse("refused", "too_many_open", { message: TOO_MANY_OPEN });
  const id = (args.askId as string | undefined) ?? crockfordId("ask");
  if (readAsk(tx.sql, id)) return refuse("taken");
  const by = byFor(p, args);
  const audience = w ? w.audience : areaAudience(home.owner);
  tx.sql.exec(
    `INSERT INTO ask (id, work_id, area_id, session_id, for_member, by, source, kind, line, why, options, accepts, recommend, state, opened_at, version, audience)
     VALUES (?, ?, ?, ?, ?, ?, 'agent', ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    id,
    w ? w.id : null,
    w ? null : area!.id,
    sessionId,
    home.owner,
    by,
    args.kind,
    line,
    why,
    JSON.stringify(options),
    accepts,
    recommend,
    tx.now,
    tx.version(),
    audience,
  );
  occurAsk(tx, readAsk(tx.sql, id)!, "open", by);
  const waiting = tx.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM ask WHERE state = 'open' AND for_member = ?", home.owner)[0]!.c;
  return applied({ askId: id, open: waiting, person: personName(tx, home.owner) });
};

/** A member's name, as their sessions have it. */
export const personName = (tx: Tx, member: string): string | null =>
  tx.sql.exec<{ n: string | null }>("SELECT owner_name AS n FROM session WHERE owner = ? AND owner_name IS NOT NULL ORDER BY created_at DESC LIMIT 1", member)[0]?.n ?? null;

/** One line for what an applied mutation did, as the raising session's turn says it. */
function appliedLine(name: string, args: Record<string, unknown>, value: unknown): string {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  switch (name) {
    case "work.start":
      return `started ${String(v.workId ?? "")}${typeof v.title === "string" ? ` "${v.title}"` : ""}`;
    case "work.end":
      return `${String(args.workId ?? "")} ended as ${String(args.as ?? "")}`;
    case "work.move":
      return `${String(args.workId ?? "")} moved to ${String(args.areaId ?? "")}`;
    case "area.create":
      return `created ${String(v.areaId ?? "")}${typeof args.name === "string" ? ` "${args.name}"` : ""}`;
    case "notes.save":
      return `saved as revision ${String(v.rev ?? "")}`;
    default:
      return "done";
  }
}

/** What the answer to a product ask does: its option is an action on the session it is about. */
function act(tx: Tx, p: Principal, a: AskRec, choice: string, edge: Parameters<MutationFn>[3]): MutationOutcome {
  const s = readSession(tx.sql, a.session_id);
  switch (choice) {
    case "leave":
      return applied();
    case "stop":
      return s ? dispatch(tx, p, "session.stop", { sid: s.id }, edge) : applied();
    case "drop":
      return a.work_id ? dispatch(tx, p, "work.end", { workId: a.work_id, as: "dropped" }, edge) : refuse("refused", "no_work");
    case "retry": {
      if (!s) return refuse("not_found");
      if (a.cause === "quiet") {
        const w = a.work_id ? readWork(tx.sql, a.work_id) : null;
        oweTurn(tx, s.id, HEAR_TEXT(w?.hear_next_at ? new Date(w.hear_next_at).toISOString() : (a.cause_key ?? "now")));
        return applied();
      }
      // A machine that is gone is started again before anything is said to it.
      if (a.cause === "machine_gone") tx.start(s.id);
      oweTurn(tx, s.id, CONTINUE_TEXT, p.kind === "platform" ? undefined : p);
      return applied();
    }
    default:
      return refuse("invalid_request", "choice");
  }
}

const askAnswer: MutationFn = (tx, p, args, edge) => {
  if (!isAskId(args.askId)) return refuse("invalid_request", "askId");
  const a = readAsk(tx.sql, args.askId);
  if (!a) return refuse("not_found");
  // The person it is for, and nobody else.
  if (!(p.kind === "platform" || (isMember(p) && p.subject === a.for_member))) return refuse(isMember(p) && visible(p, a.audience) ? "forbidden" : "not_found");
  const answer = args.answer as { choice?: unknown; text?: unknown; attachment?: unknown } | null | undefined;
  if (typeof answer !== "object" || answer === null) return refuse("invalid_request", "answer");
  if (a.state !== "open") return refuse("refused", "not_open", { state: a.state });
  const options = optionsOf(a);
  const { choice, text, attachment } = answer;
  if (text !== undefined && text !== null && (typeof text !== "string" || text.length > ANSWER_MAX)) return refuse("invalid_request", "text");
  if (attachment !== undefined && attachment !== null && (typeof attachment !== "string" || attachment.length > 200)) return refuse("invalid_request", "attachment");
  let chosen: StoredOption | null = null;
  if (a.kind === "provide") {
    if (choice !== undefined && choice !== null) return refuse("invalid_request", "choice");
    if (!(typeof text === "string" && text.trim() !== "") && typeof attachment !== "string") return refuse("invalid_request", "answer");
  } else {
    chosen = options.find((o) => o.id === choice) ?? null;
    if (!chosen) return refuse("invalid_request", "choice");
  }
  const by = byFor(p, args);
  const stored = { ...(chosen ? { choice: chosen.id } : {}), ...(typeof text === "string" && text !== "" ? { text } : {}), ...(typeof attachment === "string" ? { attachment } : {}) };
  tx.sql.exec("UPDATE ask SET state = 'answered', answer = ?, answered_by = ?, closed_at = ? WHERE id = ?", JSON.stringify(stored), by, tx.now, a.id);
  tx.stamp("ask", a.id);

  if (a.source === "product") {
    const did = act(tx, p, a, chosen!.id, edge);
    if (!did.ok) return did;
    occurAsk(tx, a, "answered", by);
    waitHappened(tx, { ask: a.id });
    return applied({ state: "answered", action: chosen!.id });
  }

  // The chosen option's mutation, as the answerer. A refusal leaves nothing of it, and the ask is void.
  let outcome = "";
  let did: MutationOutcome | null = null;
  if (chosen?.apply) {
    const was = tx.causeAsk;
    tx.causeAsk = a.id;
    did = dispatch(tx, p, chosen.apply.name, chosen.apply.args, edge);
    tx.causeAsk = was;
    if (did.ok) outcome = `\nApplied: ${chosen.apply.name} ${appliedLine(chosen.apply.name, chosen.apply.args, did.value)}.`;
    else {
      const reason = typeof did.message === "string" ? did.message : did.reason;
      tx.sql.exec("UPDATE ask SET state = 'void', void_reason = ? WHERE id = ?", reason, a.id);
      outcome = `\nIt could not be applied: ${reason}. Nothing changed.`;
    }
  }
  const state = did && !did.ok ? "void" : "answered";
  occurAsk(tx, a, state, by);
  waitHappened(tx, { ask: a.id });
  // The raising session hears at once, queued behind what it is doing, from the person who answered.
  const said = chosen ? chosen.label + (typeof text === "string" && text.trim() !== "" ? ` (${text.trim()})` : "") : typeof text === "string" && text.trim() !== "" ? text.trim() : `the file ${String(attachment)}`;
  const from = readSession(tx.sql, a.session_id);
  if (from && from.closed_at === null) oweTurn(tx, a.session_id, `Answer to your ask "${a.line}": ${said}.${outcome}`, p.kind === "platform" ? undefined : p);
  return applied({ state, ...(did?.ok ? { applied: { name: chosen!.apply!.name, value: did.value ?? null } } : {}), ...(did && !did.ok ? { voidReason: did.reason } : {}) });
};

const askWithdraw: MutationFn = (tx, p, args) => {
  if (!isAskId(args.askId)) return refuse("invalid_request", "askId");
  const a = readAsk(tx.sql, args.askId);
  if (!a) return refuse("not_found");
  // The session that raised it, or the platform.
  const own = p.kind === "agent" && p.session === a.session_id;
  if (!(own || p.kind === "platform")) return refuse("not_found");
  const why = args.why === undefined || args.why === null || args.why === "" ? null : lineOf(args.why, WHY_MAX);
  if (why === null && (own || (typeof args.why === "string" && args.why !== ""))) return refuse("invalid_request", "why");
  if (a.state !== "open") return refuse("refused", "not_open", { state: a.state });
  const by = byFor(p, args);
  withdrawAsk(tx, a, by);
  if (!own) return applied();
  // An agent's withdrawal is a line the person can read: what it no longer asks, and why.
  const areaId = a.area_id ?? (a.work_id ? (readWork(tx.sql, a.work_id)?.area_id ?? null) : null);
  const op = new Changes(tx, by).areaOp({ name: "ask.withdraw", args: { askId: a.id, line: a.line }, sessionId: a.session_id, workId: a.work_id, areaId, why, audience: a.audience, inverse: null, person: false });
  return applied({ op });
};

export const ASK_MUTATIONS = {
  "ask.open": askOpen,
  "ask.answer": askAnswer,
  "ask.withdraw": askWithdraw,
} satisfies Partial<Record<MutationName, MutationFn>>;
