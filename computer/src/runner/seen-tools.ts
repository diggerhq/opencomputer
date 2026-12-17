// list_work and add_result for a session with a part (design 025 section
// 8.10): the one read of Org a session sees its surroundings by, and the
// record of something it made.
//
// Invariants: every title, line and name list_work answers is inside one data
// block, and the text is cut at 60 000 characters with a line that says how to
// narrow it; a result's id is minted here, so a retried call is the same
// result.

import { z } from 'zod';
import { WORK_STATES } from './org.js';
import { MAX_LIST_CHARS, overviewText, readOverview } from './overview-text.js';
import { AID, asPart, EVERY, type Parts } from './part.js';
import { stamp, zoneOf } from './times.js';
import { tool, type CalvinTool } from './tool.js';
import { keyOf, workId } from './work.js';
import { block, cut } from './wrap.js';

export function seenTools(p: Parts): CalvinTool[] {
  const tools = [
    tool(
      'list_work',
      "What you can see of the work around you. An area's session: its work in the order the person sees it, with ids, states, standings, open asks and helpers, and the person's other areas. " +
        "A work's session: its work, its asks and its helpers. A helper: itself, its parent and what it started. Read it before you tell, start, move or stop something.",
      {
        area: z.string().regex(AID).optional().describe("An area's session: another area of the same person (ar_…), to see its work"),
        state: z.enum(WORK_STATES).optional().describe('Only work in this state'),
        limit: z.number().int().min(1).max(200).optional().describe('How many pieces of work, at most; default 50'),
      },
      ({ area, state, limit }) =>
        asPart(p, 'list_work', EVERY, 'could not list the work', async (spec) => {
          if (area && area !== spec.areaId && spec.part !== 'area') throw new Error("only an area's session lists another area's work");
          const o = await readOverview(p, { ...(area ? { area } : {}), ...(state ? { state } : {}), limit: limit ?? 50 });
          const zone = zoneOf(o.zone ?? p.person.zone);
          const now = o.now ? Date.parse(o.now) : Number.NaN;
          return [`It is ${stamp(Number.isNaN(now) ? p.now() : now, zone)}.`, block('data', cut(overviewText(o, spec, zone), MAX_LIST_CHARS, '[cut: narrow with state or limit]'))].join('\n');
        }),
      { alwaysLoad: true },
    ),
    tool(
      'add_result',
      'Record something this session made, so the person sees it on the work: a pull request (`pr`, ref its URL), changed files (`changes`, ref the branch or commit range), ' +
        'a `preview` or a `page` (its URL), a `file`, a `document` or a `table` (its workspace path or URL). The same kind and ref again updates the title. Answers the result\'s id (res_…), which finish and report name.',
      { kind: z.enum(['pr', 'changes', 'preview', 'page', 'file', 'document', 'table']), ref: z.string().min(1).max(2000), title: z.string().min(1).max(300) },
      ({ kind, ref, title }, call) =>
        asPart(p, 'add_result', EVERY, 'result not added', async () => {
          const id = workId('res');
          const r = await p.org.addResult(id, { sid: p.sid(), kind, ref, title }, keyOf(call));
          return `Added the result ${r.resultId ?? id}.`;
        }),
      { alwaysLoad: true },
    ),
  ];
  return tools as CalvinTool[];
}
