// What a work's session says of its work (design 025 section 8.10): `report`
// keeps the four lines the person reads, `finish` says it is finished, and
// `decided` records a choice made for them. Each is one mutation of Org
// (org.ts); an area's session and a helper are refused with the tool that is
// theirs (part.ts).
//
// Invariants: a report states `next`, `hear_next` and `wait` every time, null
// to clear, so a line is never left stale by omission; a time is parsed here
// (times.ts) and echoed in the person's zone; an agent never confirms work
// done, it finishes and the person confirms.

import { z } from 'zod';
import type { Wait } from './org.js';
import { ASKID, asPart, type Parts, RID, WID } from './part.js';
import { echo, instant } from './times.js';
import { tool, type CalvinTool } from './tool.js';
import { keyOf } from './work.js';
import { quoted } from './wrap.js';

const TIME = 'a duration from now ("45m", "2h", "3d", "1w") or ISO 8601 with an offset ("2026-12-18T09:00:00+01:00")';
const line = (what: string) => z.string().min(1).max(200).describe(what);

const on = z.union([
  z.object({ result: z.string().regex(RID), state: z.string().max(40).optional() }).strict().describe('A result (res_…) reaches `state`, or changes at all when none is named'),
  z.object({ work: z.string().regex(WID) }).strict().describe('A piece of work (wk_…) is finished or ended'),
  z.object({ ask: z.string().regex(ASKID) }).strict().describe('An ask (ask_…) is closed'),
]);

export function standingTools(p: Parts): CalvinTool[] {
  const zone = () => p.person.zone ?? 'UTC';
  const tools = [
    tool(
      'report',
      'Keep the standing of this work true: the lines the person reads on a screen of many. `stands` is where it is now. `next`, `hear_next` and `wait` must each be given every time: ' +
        'a value sets it, null clears it. `hear_next` is when the person hears from you next; `wait` is what you are waiting on, with a time to check back (`at`) or something the platform can watch (`on`). ' +
        'Report when a line changes and before ending a turn that would leave one stale.',
      {
        aim: line('What this work is for, in one line; omit to leave it as it is').optional(),
        stands: line('Where it stands now, in one line'),
        next: line('What happens next, in one line').nullable(),
        hear_next: z.string().describe(`When the person hears from you next: ${TIME}`).nullable(),
        wait: z
          .object({ line: line('What is awaited, in one line'), at: z.string().describe(`When to check back: ${TIME}`).optional(), on: on.optional() })
          .strict()
          .describe('What this work waits on. Give `on` for something the platform can watch, otherwise `at`')
          .nullable(),
      },
      ({ aim, stands, next, hear_next, wait }, call) =>
        asPart(p, 'report', ['work'], 'not reported', async (spec) => {
          if (!spec.workId) throw new Error('this session was told no work id');
          const t = { now: p.now(), zone: zone() };
          if (wait && !wait.at && !wait.on) throw new Error('wait needs `at` (a time to check back) or `on` (a result, a piece of work or an ask the platform can watch)');
          const hear = hear_next === null ? null : instant(hear_next, 'hear_next', t);
          const waitAt = wait?.at ? instant(wait.at, 'wait.at', t) : undefined;
          const sent: Wait | null = wait ? { line: wait.line, ...(waitAt ? { at: waitAt.iso } : {}), ...(wait.on ? { on: wait.on } : {}) } : null;
          const r = await p.org.report(spec.workId, { stands, next, hearNextAt: hear ? hear.iso : null, wait: sent, ...(aim ? { aim } : {}) }, keyOf(call));
          const now = r.work;
          const said = (iso: string | null | undefined) => (iso && !Number.isNaN(Date.parse(iso)) ? echo(Date.parse(iso), t.now, t.zone) : undefined);
          const w = now?.wait === undefined ? sent : now.wait;
          const cleared = r.cleared ?? [next === null && 'next', hear === null && 'hear next', sent === null && 'wait'].filter((c): c is string => !!c);
          return [
            'Reported. The standing the person now sees:',
            `Aim: ${now?.aim || aim ? quoted(now?.aim ?? aim) : 'as it was'}`,
            `Stands: ${quoted(now?.stands ?? stands)}`,
            `Next: ${(now?.next === undefined ? next : now.next) ? quoted(now?.next ?? next) : 'none'}`,
            `Hear next: ${said(now?.hearNextAt === undefined ? hear?.iso : now.hearNextAt) ?? 'no time given'}`,
            `Waiting on: ${w ? `${quoted(w.line)}${w.on ? ` (${Object.values(w.on).join(' ')})` : ''}${w.at ? `, checked ${said(w.at)}` : w.on ? ', checked in 7 days if nothing changes' : ''}` : 'nothing'}`,
            cleared.length ? `Cleared by this call: ${cleared.join(', ')}.` : 'This call cleared nothing.',
          ].join('\n');
        }),
      { alwaysLoad: true },
    ),
    tool(
      'finish',
      'Say this work is finished: `line` is what was achieved, as the person reads it in a list. Name the result (res_…, from add_result) when there is one to look at. ' +
        'It is finished, not confirmed: the person confirms it done. An open ask of yours must be answered or withdrawn first.',
      { line: line('One line: what was achieved'), result: z.string().regex(RID).optional().describe("The result's id (res_…)") },
      ({ line, result }, call) =>
        asPart(p, 'finish', ['work'], 'not finished', async (spec) => {
          if (!spec.workId) throw new Error('this session was told no work id');
          await p.org.finish(spec.workId, { line, ...(result ? { result } : {}) }, keyOf(call));
          return 'Finished, not confirmed. The person confirms it done; anything said to this work reopens it. End your turn.';
        }),
      { alwaysLoad: true },
    ),
    tool(
      'decided',
      'Record a choice you made for the person inside this work, so they can question it: `line` is the decision, `why` your reason. Use it when you chose instead of asking.',
      { line: line('One line: what you decided'), why: z.string().min(1).max(300).describe('Why, as the person will read it') },
      ({ line, why }, call) =>
        asPart(p, 'decided', ['work'], 'not recorded', async (spec) => {
          if (!spec.workId) throw new Error('this session was told no work id');
          await p.org.decided(spec.workId, { line, why }, keyOf(call));
          return 'Recorded. The person sees it under "Decided" with your reason. If they question it you get a message.';
        }),
      { alwaysLoad: true },
    ),
  ];
  return tools as CalvinTool[];
}
