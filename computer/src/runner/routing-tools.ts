// The tools that start, address and place sessions and work (design 025
// section 8.10): start_work, start_session, tell, move, stop, hold_to, and
// rename for a session with a part. Each is one call to Org (org.ts); reach
// and the limits of 8.9 are Org's, and its refusal text goes to the model
// unchanged.
//
// Invariants: an id's prefix is checked here, so a wrong id is caught at the
// call; `said` names this session and the turn it is in, never an author: Org
// asks the log who wrote the turn; a tell's message id is the tool call's id,
// so a retry delivers once.

import { z } from 'zod';
import { AID, asPart, EVERY, type Parts, WID } from './part.js';
import { checkBrief } from './spawn.js';
import { tool, type CalvinTool } from './tool.js';
import { keyOf, SID, workId } from './work.js';
import { quoted } from './wrap.js';

const why = (what: string) => z.string().min(1).max(300).optional().describe(what);
const WENT = { delivered: 'delivered', queued: 'queued behind what it is doing', digest: "goes in your parent's next digest" } as const;
const kindOf = (id: string) => (AID.test(id) ? 'area' : WID.test(id) ? 'work' : SID.test(id) ? 'session' : undefined);

export function routingTools(cwd: () => string, p: Parts): CalvinTool[] {
  const said = () => {
    const turnId = p.turn();
    return turnId ? { sid: p.sid(), turnId } : undefined;
  };
  const tools = [
    tool(
      'start_work',
      "For an area's session: start a piece of work the person will see as a row of its own, with its own session that reports to them. `brief` is everything that session needs: the goal, what is known, the constraints, what done looks like. " +
        'It is not for labour inside something already going: that is start_session.',
      {
        brief: z.string().min(3).max(20_000).describe('What the work is and what its session needs to know'),
        title: z.string().min(1).max(120).optional().describe('Its title as the person reads it in a list; omit to let it be named from the brief'),
        why: why('Why you are starting it, when nobody asked for it in so many words'),
      },
      ({ brief, title, why }, call) =>
        asPart(p, 'start_work', ['area'], 'no work started', async (spec) => {
          const id = workId('wk');
          const r = await p.org.startWork({ areaId: spec.areaId, workId: id, brief, ...(title ? { title } : {}), ...(why ? { why } : {}), said: said() }, keyOf(call));
          return `Started ${r.workId ?? id} ${quoted(r.title ?? title ?? '')}${r.sessionId ? ` (session ${r.sessionId})` : ''}. It reports to the person itself; you are told when it finishes or needs something.`;
        }),
      { alwaysLoad: true },
    ),
    tool(
      'start_session',
      'Start a helper: another session that does part of this work in its own fresh workspace fork, beyond this turn, and that the person can see, steer and stop. You are woken with its last words when it ends a turn. ' +
        'Use it for labour that takes longer than you should stay silent, or that should run beside others. For a search or a check you need before you can go on, use a sub-agent of the harness instead: it returns into this turn. ' +
        'For anything beyond a one-line task, put what it needs in a Markdown brief, commit and push it to its repository\'s default branch, and pass its path.',
      {
        task: z.string().min(3).max(150).describe('One line, imperative: what the helper should do'),
        brief_path: z.string().optional().describe('Workspace-relative path of the brief, a Markdown file on its repository\'s default branch, with an optional anchor'),
      },
      ({ task, brief_path }, call) =>
        asPart(p, 'start_session', EVERY, 'no session started', async () => {
          if (/\n/.test(task.trim())) throw new Error('task must be one line; the brief holds the rest');
          const briefPath = brief_path?.trim() || undefined;
          if (briefPath) await checkBrief(cwd(), briefPath);
          const sid = workId('cs');
          const r = await p.org.startSession({ sid, parent: p.sid(), task: task.trim(), ...(briefPath ? { briefPath } : {}) }, keyOf(call));
          return `Started ${r.sid ?? sid} . You are woken with its last words when it ends a turn; do not poll it.`;
        }),
      { alwaysLoad: true },
    ),
    tool(
      'tell',
      'Send words to another session: an area (ar_…, its session), a piece of work (wk_…, its session) or a session (cs_…) within your reach. It arrives there as a message. ' +
        '`handOn: true` passes on a line the person said to you that belongs with that session; they are told where it went. A helper sets `blocking: true` when it cannot go on without its parent.',
      {
        to: z.string().describe('An area (ar_…), a piece of work (wk_…) or a session (cs_…)'),
        text: z.string().min(1).max(100_000),
        handOn: z.boolean().optional().describe("Pass on the person's line from this turn"),
        blocking: z.boolean().optional().describe('A helper to its parent: deliver now, not in the next digest'),
      },
      ({ to, text, handOn, blocking }, call) =>
        asPart(p, 'tell', EVERY, 'not told', async () => {
          to = to.trim();
          if (!kindOf(to)) throw new Error('`to` is an area (ar_…), a piece of work (wk_…) or a session (cs_…)');
          const from = handOn ? said() : undefined;
          if (handOn && !from) throw new Error('refused not_said: this turn has no line of a person to hand on');
          const r = await p.org.tell({ id: keyOf(call), to, text, ...(handOn ? { handOn, said: from } : {}), ...(blocking ? { blocking } : {}) }, keyOf(call));
          const who = `the ${r.to?.kind ?? kindOf(to)}${r.to?.kind === 'session' || !r.to?.kind ? '' : "'s session"} ${r.to?.id ?? to}${r.to?.name ? ` ${quoted(r.to.name)}` : ''}`;
          return `Told ${who}: ${r.delivery ? WENT[r.delivery] : 'accepted, and delivered when it can be'}.${handOn ? " The person's line went with it, and they see where it went." : ''}`;
        }),
      { alwaysLoad: true },
    ),
    tool(
      'move',
      'Put a piece of work in another area. An area\'s session moves work of its area; a work\'s session moves itself. The person sees the move with your reason and can undo it; work a person placed stays where they put it.',
      { work: z.string().regex(WID).optional().describe("The work (wk_…); a work's session may omit it for itself"), area: z.string().regex(AID).describe('The area to put it in (ar_…)'), why: why('Why it belongs there') },
      ({ work, area, why }, call) =>
        asPart(p, 'move', ['area', 'work'], 'not moved', async (spec) => {
          const id = work ?? (spec.part === 'work' ? spec.workId : undefined);
          if (!id) throw new Error('name the work (wk_…); list_work shows it');
          if (spec.part === 'work' && id !== spec.workId) throw new Error("a work's session moves only its own work; tell the area's session what should move");
          await p.org.move(id, { areaId: area, ...(why ? { why } : {}) }, keyOf(call));
          return 'Moved. Listed for the person with your reason and an undo.';
        }),
    ),
    tool(
      'stop',
      'Stop what a session within your reach is doing now. It keeps what it did and can be told to go on. A helper you stop is finished with.',
      { target: z.string().describe("A session (cs_…), or a piece of work (wk_…) for that work's session"), why: why('Why, as the person will read it') },
      ({ target, why }, call) =>
        asPart(p, 'stop', EVERY, 'not stopped', async () => {
          target = target.trim();
          const kind = kindOf(target);
          if (kind !== 'session' && kind !== 'work') throw new Error("`target` is a session (cs_…), or a piece of work (wk_…) for that work's session");
          const r = await p.org.stop(target, why ? { why } : {}, keyOf(call));
          return `Stopped ${r.name ? quoted(r.name) : `the ${kind === 'work' ? "work's session" : 'session'} ${target}`}. It keeps what it did and can be told to go on.`;
        }),
    ),
    tool(
      'hold_to',
      "For an area's session: set the line that says what this area is held to, as the person reads it at the head of the area. A line the person wrote stays.",
      { line: z.string().min(1).max(200) },
      ({ line }, call) =>
        asPart(p, 'hold_to', ['area'], 'not set', async (spec) => {
          await p.org.holdTo(spec.areaId, { heldTo: line }, keyOf(call));
          return 'Set.';
        }),
    ),
    tool(
      'rename',
      "Rename something: an area's session renames its area (ar_…) or a piece of its work (wk_…); a work's session renames its work or a helper (cs_…). With no `target`, itself. A name a person set stays: the refusal says so.",
      { target: z.string().optional().describe('An area (ar_…), a piece of work (wk_…) or a session (cs_…); omit for your own area or work'), name: z.string().min(1).max(200).describe('At most 120 characters; 80 for an area') },
      ({ target, name }, call) =>
        asPart(p, 'rename', ['area', 'work'], 'not renamed', async (spec) => {
          const id = target?.trim() || (spec.part === 'area' ? spec.areaId : spec.workId);
          const kind = id && kindOf(id);
          if (!id || !kind) throw new Error('`target` is an area (ar_…), a piece of work (wk_…) or a session (cs_…)');
          if (kind === 'area' && (spec.part !== 'area' || id !== spec.areaId)) throw new Error(spec.part === 'area' ? "an area's session renames only its own area" : `an area is renamed by its own session; tell it (${spec.areaId}) what the name should be`);
          const max = kind === 'area' ? 80 : 120;
          if (name.length > max) throw new Error(`a name for ${kind === 'area' ? 'an area' : `a ${kind}`} is at most ${max} characters; this is ${name.length}`);
          await p.org.rename(id, name, keyOf(call));
          return `Renamed the ${kind} ${id}.`;
        }),
    ),
  ];
  return tools as CalvinTool[];
}
