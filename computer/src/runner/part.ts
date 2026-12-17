// A session's part as its tools see it (design 025 sections 8.9 and 8.10):
// the `PartSpec` Org last sent, Org itself, the clock and the person's zone,
// and the refusal a tool gives a part it is not for. The tool list is one for
// every session, because a harness and its tools exist before the session they
// will serve is known; a tool that is not for the caller's part answers with a
// refusal that names the right tool, and Org enforces the same split.
//
// Invariants: the spec is read when a tool runs, never when the list is built;
// a session with no part is refused every tool of areas and work, and nothing
// is called for it; the refusal texts are the design's.

import type { Part, PartSpec } from '../protocol.js';
import { type Org, orgClient } from './org.js';
import type { ToolResult } from './tool.js';
import { answer, said, type Work } from './work.js';

export const WID = /^wk_[0-9a-hjkmnp-tv-z]{16}$/;
export const AID = /^ar_[0-9a-hjkmnp-tv-z]{16}$/;
export const ASKID = /^ask_[0-9a-hjkmnp-tv-z]{16}$/;
export const RID = /^res_[0-9a-hjkmnp-tv-z]{16}$/;

export interface Parts {
  org: Org;
  /** The session's part now; null: none. */
  spec(): PartSpec | null;
  /** The session's own id (`cs_`). */
  sid(): string;
  /** The turn a call is made in. */
  turn(): string | undefined;
  /** The session has a Slack surface. */
  slack(): boolean;
  now(): number;
  /** The person's zone and name, from the last read of Org: every echoed time is in the zone. */
  person: { zone?: string; name?: string };
}

const made = new WeakMap<Work, Parts>();

/** The one `Parts` of `w`: the note and every tool share what a read of Org last said of the person. */
export function partsOf(w: Work, now: () => number = Date.now): Parts {
  let p = made.get(w);
  if (!p) {
    const turn = () => w.turn?.();
    p = { org: w.org ?? orgClient(w.api, turn), spec: () => w.session().part ?? null, sid: () => w.session().id, turn, slack: () => !!w.session().slackThread, now, person: {} };
    made.set(w, p);
  }
  return p;
}

const SESSION_OF: Record<Part, string> = { area: "an area's session", work: "the session of a piece of work", helper: 'a helper' };

/** What a tool with no part to act for answers: nothing of areas and work applies to the session. */
export const NO_PART = (tool: string) => `${tool} is for a session of an area or of a piece of work, and this session is neither. Nothing was done.`;

/**
 * The refusal of 025 section 8.10 for `tool` called by `spec.part`, or undefined when the tool is for that part.
 * `For` lists the parts a tool is for; a pair the design's table does not name gets a plain sentence.
 */
export function notForPart(spec: PartSpec, tool: string, For: readonly Part[]): string | undefined {
  const part = spec.part;
  if (For.includes(part)) return undefined;
  const area = spec.areaId;
  if (['report', 'finish', 'decided'].includes(tool)) {
    return part === 'area'
      ? `${tool} is for the session of a piece of work. An area has a held-to line (hold_to) and notes (notes_edit).`
      : `${tool} is for the work's own session. Your last words are your report; to say something sooner, tell your parent.`;
  }
  if ((tool === 'ask' || tool === 'withdraw') && part === 'helper') return 'A helper does not ask the person. Start your last line with BLOCKED: and say what you need, or tell your parent with blocking: true.';
  if (tool === 'start_work') {
    return part === 'work'
      ? `start_work is for an area's session. For labour inside this work use start_session. If this is separate work the person should see, tell your area's session (${area}) and it will start it.`
      : "start_work is for an area's session. Tell your parent what you think should be started.";
  }
  if (tool === 'hold_to' || tool === 'notes_edit') return `${tool} is for the area's session. Tell it (${area}) what should change.`;
  if ((tool === 'move' || tool === 'rename') && part === 'helper') return `${tool} is for the area's or the work's session. Say it in your last words.`;
  return `${tool} is not for ${SESSION_OF[part]}.`;
}

/** Runs the body of a tool of areas and work for a session whose part it is for; any other is refused before a call is made. */
export function asPart(p: Parts, tool: string, For: readonly Part[], what: string, run: (spec: PartSpec) => Promise<string>): Promise<ToolResult> {
  let spec: PartSpec | null;
  try {
    spec = p.spec();
  } catch {
    spec = null; // a session with no id on the API yet has no part either
  }
  if (!spec) return Promise.resolve(said(NO_PART(tool), true));
  const no = notForPart(spec, tool, For);
  if (no) return Promise.resolve(said(no, true));
  return answer(what, () => run(spec));
}

export const EVERY: readonly Part[] = ['area', 'work', 'helper'];
