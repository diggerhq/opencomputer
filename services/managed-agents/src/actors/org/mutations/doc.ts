// `doc.save`, `read.set`, `pref.set` (spec 39, 22.3).
//
// A Doc's `spans` are `{ from, to, by }[]`: 0-based line ranges, `to` exclusive, each with who wrote
// those lines. Only a person's spans matter: an agent's save may not change a line inside one. A
// person's span is unchanged when its lines still appear, in order and together, in the new text;
// the server then moves the span to where they are. An agent's own lines are not marked.

import { isId } from "../../../ids/session-ids.js";
import type { Principal } from "../../../auth/principal.js";
import { crockfordId } from "../../../ids/crockford.js";
import { isPerson } from "../audience.js";
import { isPublished } from "../bot-state.js";
import { parse } from "../parse-json.js";
import { readSession, topOf, type SessionRec } from "../records.js";
import type { Tx } from "../tx.js";
import { isMember, isOwnSession, ownsSession, reach, seesSession } from "../who-may.js";
import { anchorOf, targetThread } from "./anchor.js";
import { byFor, isBy, isSid, isStr, isTid } from "./args.js";
import { applied, refuse, refuseKeeping, type MutationFn } from "./outcome.js";
import type { MutationName } from "./table.js";

export type Span = { from: number; to: number; by: string };

/** Most spans a Doc keeps, so that what is stored can always be sent back. */
const SPANS_MAX = 1000;

const lines = (text: string): string[] => (text === "" ? [] : text.split("\n"));

function validSpans(v: unknown, count: number): v is Span[] {
  return (
    Array.isArray(v) &&
    v.length <= SPANS_MAX &&
    v.every((s) => typeof s === "object" && s !== null && Number.isInteger(s.from) && Number.isInteger(s.to) && s.from >= 0 && s.from < s.to && s.to <= count && isBy(s.by))
  );
}

/**
 * The person's spans of `old` moved onto `text`, and whether every one survived. A span whose lines
 * are no longer there together is dropped (and `kept` is false).
 */
export function relocate(oldText: string, oldSpans: Span[], text: string): { spans: Span[]; kept: boolean } {
  const before = lines(oldText);
  const after = lines(text);
  const out: Span[] = [];
  let kept = true;
  let from = 0;
  for (const span of [...oldSpans].filter((s) => isPerson(s.by)).sort((a, b) => a.from - b.from)) {
    const block = before.slice(span.from, span.to);
    let at = -1;
    for (let i = from; i + block.length <= after.length; i++) {
      if (block.every((line, j) => after[i + j] === line)) {
        at = i;
        break;
      }
    }
    if (at < 0) {
      kept = false;
      continue;
    }
    out.push({ from: at, to: at + block.length, by: span.by });
    from = at + block.length;
  }
  return { spans: out, kept };
}

/** Most pairs of lines a save's change is compared over: 4,000 lines changed against 4,000. A byte each while it is. */
const AUTHORED_PAIRS_MAX = 16_000_000;

/**
 * The spans of `text` after `by` saved it over `old` and said nothing of who wrote what (design 028 6.1): every line
 * that changed is theirs, and each that did not keeps its author. Lines are matched in order (the longest run of them
 * in common), so one moved counts as written anew. Null when that cannot be told or kept (more changed than
 * `AUTHORED_PAIRS_MAX`, more than `SPANS_MAX` spans): the save is refused, for no line is given to one who did not write it.
 */
export function authored(oldText: string, oldSpans: Span[], text: string, by: string): Span[] | null {
  const before = lines(oldText);
  const after = lines(text);
  const was: (string | null)[] = before.map(() => null);
  for (const s of oldSpans) for (let i = s.from; i < s.to && i < was.length; i++) was[i] = s.by;
  const is: (string | null)[] = after.map(() => by);
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  for (let i = 0; i < head; i++) is[i] = was[i]!;
  for (let i = 1; i <= tail; i++) is[after.length - i] = was[before.length - i]!;
  // Of the changed middle, only a line that is on both sides can have kept its author.
  const common = (from: string[], of: string[]): number[] => {
    const there = new Set(of.slice(head, of.length - tail));
    return from.flatMap((line, i) => (i >= head && i < from.length - tail && there.has(line) ? [i] : []));
  };
  const a = common(before, after);
  const b = common(after, before);
  if (a.length * b.length > AUTHORED_PAIRS_MAX) return null;
  // `run[j]`: the longest run in common of a[i…] and b[j…], for the row in hand. `skip`: whether that run leaves out a[i].
  const width = b.length;
  const skip = new Uint8Array(a.length * width);
  let run = new Uint32Array(width + 1);
  let below = new Uint32Array(width + 1);
  for (let i = a.length - 1; i >= 0; i--) {
    [run, below] = [below, run];
    const line = before[a[i]!];
    for (let j = width - 1; j >= 0; j--) {
      if (line === after[b[j]!]) run[j] = below[j + 1]! + 1;
      else if (below[j]! >= run[j + 1]!) (run[j] = below[j]!), (skip[i * width + j] = 1);
      else run[j] = run[j + 1]!;
    }
  }
  for (let i = 0, j = 0; i < a.length && j < width; ) {
    if (before[a[i]!] === after[b[j]!]) is[b[j++]!] = was[a[i++]!]!;
    else if (skip[i * width + j] === 1) i++;
    else j++;
  }
  const out: Span[] = [];
  for (let i = 0; i < is.length; i++) {
    const who = is[i];
    if (who === null || who === undefined) continue;
    const last = out[out.length - 1];
    if (last && last.to === i && last.by === who) last.to = i + 1;
    else out.push({ from: i, to: i + 1, by: who });
  }
  // More than a save may state would refuse the app's next save of this text.
  return out.length > SPANS_MAX ? null : out;
}

/**
 * The spans a Doc has once `text`, which `by` offered, is accepted over it. Worked out here, never taken from the offer:
 * the owner is not shown them, and a line named as a person's that they did not write would be kept from every agent as
 * theirs. A person's lines the offer left stay theirs; the others are `by`'s, which marks none when that is an agent.
 */
export function spansOnAccept(sql: Tx["sql"], of: SessionRec, text: string, by: string): Span[] {
  const doc = docOf(sql, topOf(sql, of));
  const was = parse<Span[]>(doc.spans, []);
  return authored(doc.text, was, text, by)?.filter((s) => isPerson(s.by)) ?? relocate(doc.text, was, text).spans;
}

/** An open proposal of a kind on a target, voiding older open ones of that kind (spec 39, `proposal.create`). */
export function openProposal(tx: Tx, o: { id: string; kind: string; target: string; by: string; what: string; args: unknown }): void {
  const anchor = anchorOf(tx, o.target)!;
  // The proposing call's place in the log (design 026 5.1), when the proposal is on the thread that made it.
  const call = anchor.sessionId !== null && tx.anchor?.session === anchor.sessionId ? tx.anchorFor(anchor.sessionId) : null;
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM proposal WHERE target = ? AND kind = ? AND state = 'open'", o.target, o.kind)) {
    tx.sql.exec("UPDATE proposal SET state = 'void' WHERE id = ?", r.id);
    tx.stamp("proposal", r.id);
  }
  tx.sql.exec(
    "INSERT INTO proposal (id, kind, target, by, what, args, state, at_seq, at_call, turn_id, version, audience) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)",
    o.id,
    o.kind,
    o.target,
    o.by,
    o.what,
    o.args === undefined ? null : JSON.stringify(o.args),
    call?.seq ?? anchor.atSeq,
    call?.call ?? null,
    call?.turn ?? null,
    tx.version(),
    anchor.audience,
  );
  tx.occur({ key: `${o.target}:org:${tx.version()}:proposal.created`, kind: "proposal.created", sessionId: anchor.sessionId, by: o.by, audience: anchor.audience });
}

// ------------------------------------------------------------------ doc.save

type OfferRec = { id: string; kind: string; target: string; by: string; args: string | null };

/** Whether an `edit` proposal is of this text, on this revision. */
const offers = (r: OfferRec, baseRev: number, text: string): boolean => {
  const a = parse<{ baseRev?: unknown; text?: unknown }>(r.args ?? "", {});
  return a.baseRev === baseRev && a.text === text;
};

type DocRec = { track_id: string; session_id: string; rev: number; text: string; spans: string };

/** The Doc of a top-level thread: its row, or what it is before its first save. `key` is what its revisions are stored under. */
export function docOf(sql: Tx["sql"], top: Pick<SessionRec, "id">): { key: string; rev: number; text: string; spans: string; stored: boolean } {
  const d = sql.exec<DocRec>("SELECT track_id, session_id, rev, text, spans FROM doc WHERE session_id = ?", top.id)[0];
  return d ? { key: d.track_id, rev: d.rev, text: d.text, spans: d.spans, stored: true } : { key: top.id, rev: 0, text: "", spans: "[]", stored: false };
}

/**
 * `doc.save { sid | tid, baseRev, text, spans }` (design 026 6.3): the Doc belongs to the top-level
 * thread above `sid`, and is made by its first save. An older client's `tid` names the thread that
 * track became. The owner, or an agent of a thread in it, may save; of a bot's
 * Doc, no agent but the bot's own. Of a published bot's, no agent at all: its own offers each change to
 * the owner, as an `edit` proposal, since what anyone tells the bot would else reach everyone it answers (design 031, guarantee 8).
 */
const docSave: MutationFn = (tx, p, args) => {
  const { baseRev, text } = args;
  if (!isSid(args.sid) && !isTid(args.tid)) return refuse("invalid_request", "sid");
  if (!Number.isInteger(baseRev)) return refuse("invalid_request", "baseRev");
  if (typeof text !== "string" || text.length > 200_000) return refuse("invalid_request", "text");
  const named = targetThread(tx, isSid(args.sid) ? args.sid : (args.tid as string));
  if (!named || !seesSession(tx.sql, p, named)) return refuse("not_found");
  const top = topOf(tx.sql, named);
  if (!(p.kind === "platform" || ownsSession(p, top) || reach(tx.sql, p, named) === "act")) return refuse("not_found");
  // A bot's Doc is what it is told of itself: an agent under it reports to it, and does not write there (design 028 7).
  if (p.kind === "agent" && top.bot === 1 && !isOwnSession(p, top.id)) return refuse("refused", "doc_read_only");
  const doc = docOf(tx.sql, top);
  if (baseRev !== doc.rev) return refuse("conflict", "conflict", { rev: doc.rev, text: doc.text });
  const by = byFor(p, args);

  let spans: Span[];
  if (p.kind === "agent") {
    const moved = relocate(doc.text, parse<Span[]>(doc.spans, []), text);
    const published = isPublished(top);
    if (!moved.kept || published) {
      const same = (r: OfferRec) => r.kind === "edit" && r.target === top.id && r.by === by && offers(r, doc.rev, text);
      const asked = isId("prp", args.proposalId) ? args.proposalId : undefined;
      const known = asked && tx.sql.exec<OfferRec>("SELECT id, kind, target, by, args FROM proposal WHERE id = ?", asked)[0];
      if (known && !same(known)) return refuse("taken");
      // This request again, or this change offered already and waiting: the answer it had, and nothing new for the owner.
      const offered = known || tx.sql.exec<OfferRec>("SELECT id, kind, target, by, args FROM proposal WHERE target = ? AND kind = 'edit' AND state = 'open'", top.id).find(same);
      if (offered) return refuse("refused", "proposed", { proposalId: offered.id });
      const proposalId = asked ?? crockfordId("prp");
      return refuseKeeping("refused", "proposed", { proposalId }, (k) =>
        openProposal(k, { id: proposalId, kind: "edit", target: top.id, by, what: published ? "Change this bot's instructions" : top.bot === 1 ? "Change lines you wrote in this bot's instructions" : "A change to lines you wrote in the Doc", args: { baseRev: doc.rev, text } }),
      );
    }
    spans = moved.spans;
  } else if (args.spans === undefined) {
    const told = authored(doc.text, parse<Span[]>(doc.spans, []), text, by);
    if (!told) return refuse("refused", "too_many_changes");
    spans = told;
  } else {
    if (!validSpans(args.spans, lines(text).length)) return refuse("invalid_request", "spans");
    spans = args.spans;
  }

  const rev = doc.rev + 1;
  if (doc.stored) tx.sql.exec("UPDATE doc SET rev = ?, text = ?, spans = ? WHERE session_id = ?", rev, text, JSON.stringify(spans), top.id);
  else tx.sql.exec("INSERT INTO doc (track_id, session_id, rev, text, spans, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?)", top.id, top.id, rev, text, JSON.stringify(spans), tx.version(), top.audience);
  tx.stamp("doc", top.id);
  tx.sql.exec("INSERT OR REPLACE INTO doc_rev (track_id, rev, by, at, text) VALUES (?, ?, ?, ?, ?)", doc.key, rev, by, tx.now, text);
  return applied({ rev });
};

// ------------------------------------------------------------------ read.set, pref.set (a member's own)

const readSet: MutationFn = (tx, p, args) => {
  const { sid, seq } = args;
  if (!isSid(sid)) return refuse("invalid_request", "sid");
  if (!Number.isInteger(seq) || (seq as number) < 0) return refuse("invalid_request", "seq");
  if (!isMember(p)) return refuse("not_found");
  const s = readSession(tx.sql, sid);
  if (!s || !seesSession(tx.sql, p, s)) return refuse("not_found");
  const audience = `member:${p.subject}`;
  const now = tx.sql.exec<{ read_seq: number }>("SELECT read_seq FROM read WHERE member = ? AND session_id = ?", p.subject, sid)[0]?.read_seq;
  if (now !== undefined && now >= (seq as number)) return applied();
  tx.sql.exec("INSERT OR REPLACE INTO read (member, session_id, read_seq, version, audience) VALUES (?, ?, ?, ?, ?)", p.subject, sid, seq, tx.version(), audience);
  return applied();
};

const prefSet: MutationFn = (tx, p, args) => {
  const { key, value } = args;
  if (!isStr(key, 100)) return refuse("invalid_request", "key");
  const json = JSON.stringify(value ?? null);
  if (json.length > 20_000) return refuse("invalid_request", "value");
  if (!isMember(p)) return refuse("not_found");
  tx.sql.exec("INSERT OR REPLACE INTO pref (member, key, value, version, audience) VALUES (?, ?, ?, ?, ?)", p.subject, key, json, tx.version(), `member:${p.subject}`);
  return applied();
};

export const DOC_MUTATIONS = {
  "doc.save": docSave,
  "read.set": readSet,
  "pref.set": prefSet,
} satisfies Partial<Record<MutationName, MutationFn>>;

/** Whether `p` may answer a proposal on `target`: a member who owns it (19.2). */
export function ownsTarget(tx: Tx, p: Principal, target: string): boolean {
  if (p.kind === "platform") return true;
  const anchor = anchorOf(tx, target);
  return anchor !== null && isMember(p) && anchor.owner === p.subject;
}
