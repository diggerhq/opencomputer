// One tool list for a session with a part and one without (design 025
// section 8.10; work 171 section 5.2). A harness and its tools exist before
// the session they will serve, so the tools of areas and work sit beside the
// ones of tracks and threads, and each call is answered by what the session
// is when it is made.
//
// Invariants: a session with no part runs every tool of before exactly as
// before, and is refused the new ones without a call (part.ts); a session
// with a part is refused a tool of tracks with the name of the tool that
// replaced it, and nothing is called; where both lists have a name, one tool
// carries the wider schema and the part decides which body runs, a session
// with no part being held to the schema of before.

import { z } from 'zod';
import type { PartSpec } from '../protocol.js';
import type { Parts } from './part.js';
import type { CalvinTool } from './tool.js';
import { said } from './work.js';

/** What replaced a tool of tracks and threads, said to a session with a part. */
const INSTEAD: Record<string, (s: PartSpec) => string> = {
  start_thread: (s) => (s.part === 'area' ? 'To start work the person sees, use start_work; for a helper under this session, start_session.' : 'Use start_session.'),
  track_this: () => 'There are no tracks here: work lives in an area, and a helper is started with start_session.',
  start_track: (s) => (s.part === 'area' ? 'Use start_work.' : `Tell your area's session (${s.areaId}) what should be started.`),
  place_thread: () => 'Work is put in an area with move.',
  mark_ready: (s) => (s.part === 'work' ? 'Use finish when the work is finished, or report to say where it stands.' : s.part === 'helper' ? 'Your last words are your report.' : 'An area has nothing to mark ready; its work finishes itself.'),
  need_you: (s) => (s.part === 'helper' ? 'A helper does not ask the person. Start your last line with BLOCKED: and say what you need, or tell your parent with blocking: true.' : 'Use ask.'),
  propose_done: (s) => (s.part === 'work' ? 'Use finish; the person confirms it done.' : s.part === 'helper' ? 'Your last words are your report.' : 'A piece of work is finished by its own session.'),
  tell_track: () => 'Use tell, with the id of the area (ar_…), the work (wk_…) or the session (cs_…).',
  tell_thread: () => 'Use tell, with the id of the area (ar_…), the work (wk_…) or the session (cs_…).',
  stop_thread: () => 'Use stop.',
  set_stand: (s) => (s.part === 'work' ? 'Use report.' : s.part === 'area' ? 'An area has a held-to line (hold_to) and notes (notes_edit).' : 'Your last words are your report.'),
  doc_read: () => 'Use notes_read.',
  doc_edit: (s) => (s.part === 'area' ? 'Use notes_edit.' : `notes_edit is for the area's session. Tell it (${s.areaId}) what should change.`),
};

const specOf = (p: Parts): PartSpec | null => {
  try {
    return p.spec();
  } catch {
    return null; // no session yet: no part
  }
};

/**
 * `before` (the tools as they were) and `parts` (the tools of areas and work) as one list.
 * A name in both is served by the tool of `parts`, whose schema is the wider, and runs the body of `before` for a session with no part.
 */
export function switched(before: CalvinTool[], parts: CalvinTool[], p: Parts): CalvinTool[] {
  const next = new Map(parts.map((t) => [t.name, t]));
  const out = before.map((old): CalvinTool => {
    const now = next.get(old.name);
    next.delete(old.name);
    if (now) {
      return {
        ...now,
        description: `${now.description}\nIn a session with no area or work: ${old.description}`,
        alwaysLoad: now.alwaysLoad || old.alwaysLoad,
        handler: (args, call) => {
          if (specOf(p)) return now.handler(args, call);
          // The wider schema let the input through; a session with no part is held to the schema it had.
          const was = z.object(old.inputSchema).safeParse(args);
          if (was.success) return old.handler(was.data, call);
          const issues = was.error.issues.map((i) => `${i.path.join('.') || '(input)'}: ${i.message}`).join('; ');
          return Promise.resolve(said(`Invalid arguments for tool ${old.name}: ${issues}`, true));
        },
      };
    }
    const instead = INSTEAD[old.name];
    if (!instead) return old;
    return {
      ...old,
      handler: (args, call) => {
        const spec = specOf(p);
        return spec ? Promise.resolve(said(`${old.name} is not for a session of an area or of work. ${instead(spec)} Nothing was done.`, true)) : old.handler(args, call);
      },
    };
  });
  return [...out, ...next.values()];
}
