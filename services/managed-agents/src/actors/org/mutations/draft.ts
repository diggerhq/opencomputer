// `draft.set` (work 215): what a person typed in a box and has not sent, kept so their other devices, and a
// reinstalled app, have it. A member's own, like `read.set` and `pref.set`: the row's audience is them alone, it
// writes no op, and nothing of it reaches a thread's log, another member or an agent.

import { isMember } from "../who-may.js";
import { isSid } from "./args.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import type { MutationName } from "./table.js";

/** The longest text a box sends (a turn's `input`, http/api/session-input.ts), and the longest two kept together. */
export const DRAFT_MAX = 100_000;
const KEPT_MAX = 2 * DRAFT_MAX;

const isBox = (v: unknown): v is string => v === "new" || isSid(v);
const isTurn = (v: unknown): v is string => typeof v === "string" && /^tn_[0-9A-Za-z]{4,60}$/.test(v);

/** Texts kept together, the earlier first, as the web app joins a box's texts. */
const joined = (a: string, b: string) => [a, b].filter((t) => t.trim()).join("\n\n");

/**
 * What a box holds after a save of `text` typed on revision `base`, when the server has `have` at `rev`. The rule
 * (work 215, "Two devices"): the server never chooses between two texts.
 * - Typed on what is there (`base` is `rev`), or nothing is there: the text sent.
 * - Typed on an older revision: the text sent when it already holds what is there, what is there when it holds the
 *   text sent, else both, what is there first. An empty text (sent, or cleared) leaves what another device put there.
 */
export function mergeDraft(have: { text: string; rev: number } | undefined, text: string, base: number): string {
  if (!have || have.rev === base || !have.text.trim()) return text;
  if (!text.trim()) return have.text;
  if (text.includes(have.text)) return text;
  if (have.text.includes(text)) return have.text;
  return joined(have.text, text);
}

const draftSet: MutationFn = (tx, p, args) => {
  const { box, text, base } = args;
  const unsent = args.unsent ?? null;
  if (!isBox(box)) return refuse("invalid_request", "box");
  if (typeof text !== "string" || text.length > DRAFT_MAX) return refuse("invalid_request", "text");
  if (typeof base !== "number" || !Number.isSafeInteger(base) || base < 0) return refuse("invalid_request", "base");
  if (unsent !== null && !isTurn(unsent) && !isSid(unsent)) return refuse("invalid_request", "unsent");
  if (!isMember(p)) return refuse("not_found");
  const have = tx.sql.exec<{ text: string; rev: number; unsent: string | null }>("SELECT text, rev, unsent FROM draft WHERE member = ? AND box = ?", p.subject, box)[0];
  const next = mergeDraft(have, text, base);
  if (next.length > KEPT_MAX) return refuse("refused", "too_long");
  // A text kept beside the one sent is no longer that message alone.
  const mark = next === text ? (unsent as string | null) : null;
  if (have && next === have.text && mark === have.unsent) return applied({ rev: have.rev, text: have.text });
  if (!have && !next) return applied({ rev: 0, text: "" });
  const rev = (have?.rev ?? 0) + 1;
  tx.sql.exec(
    "INSERT OR REPLACE INTO draft (member, box, text, rev, unsent, at, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    p.subject, box, next, rev, mark, tx.now, tx.version(), `member:${p.subject}`,
  );
  return applied({ rev, text: next });
};

export const DRAFT_MUTATIONS = {
  "draft.set": draftSet,
} satisfies Partial<Record<MutationName, MutationFn>>;
