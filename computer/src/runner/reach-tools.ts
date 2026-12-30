// The tools a thread has on the threads around it (design 026 5.5, 5.6, 8.1):
// see the work (list_work), move or rename itself or a thread under it
// (place_thread, rename), steer or stop a thread under it and tell its parent
// (tell_thread, stop_thread), end those under it and take that back
// (mark_done, reopen_thread); make a
// top-level thread a bot (set_bot; design 028 5.5, 9.1). Each is one call to the public API (work.ts,
// cloud.ts); Org's one reach check decides what a call may touch, and a
// refusal comes back as the tool's failed result.
//
// Invariants: what Org refuses is told, never worked around; a move or
// a Done a person's choice stands in the way of becomes a proposal to them, never a retry; a
// message to the caller's parent is queued behind its work, never steers it,
// but for a bot's conversation, whose person waits (design 028 5.5).

import { z } from 'zod';
import { mintId } from '../session-ids.js';
import { CloudError } from './cloud.js';
import type { MutationValues, WhenInput } from './mutation-table.js';
import type { StartBlock } from './start-block.js';
import { sessionOf, underOf } from './threads.js';
import { tool, type CalvinTool } from './tool.js';
import { answer, explain, keyOf, mutate, refusal, said, type Work } from './work.js';
import { NAME_RULE } from './harness/title.js';

/** Rows per page of list_work. */
export const LIST_PAGE = 80;

/** A schedule of a thread that has not ended (design 027), as the overview says it. */
export interface ListedSchedule {
  id: string;
  when: WhenInput;
  status: string;
  nextAt: string | null;
  lastRun: string | null;
  input: string;
}

/** Threads one mark_done takes. */
const DONE_MAX = 50;

/** Why Org leaves a Done to the person, by its reason: each is offered to them. */
const THEIRS_TO_END: Record<string, string> = {
  user_set: 'a person started, placed or reopened it or a thread under it',
  waits_on_them: 'something in it or under it waits on them',
};

/** Why a thread is not Done and what to do about it, by Org's reason. */
const NOT_ENDED: Record<string, string> = {
  not_found: "no thread under you has that id (list_work shows those that are); or this is a conversation of a bot, and only the bot's own thread marks Done",
  scheduled: 'it or a thread under it has a schedule still to run, which would end with it; end the schedule first if it has done its job',
  working: 'something in it or under it is still at work; you are told when it stops, or stop_thread it first if it is no longer wanted',
  is_conversation: 'it is a conversation of a bot, which ends with its bot',
};

/** Why a thread stays Done, by Org's reason. */
const NOT_REOPENED: Record<string, string> = {
  not_found: "no thread under you has that id (list_work shows those that are); or this is a conversation of a bot, and only the bot's own thread reopens",
  user_set: 'you did not end it, or a Done thread above it that would open too, so it is for the person to reopen; ask them',
  is_conversation: 'it is a conversation of a bot, which is open while its bot is',
  bot_ended: 'the bot it belongs to was ended for good',
};

/** What a thread made, as the overview says it: `ref` is a pull request's or preview's URL, a file's path. */
export interface ListedResult {
  type?: string;
  ref?: string;
  title?: string | null;
  state?: string | null;
}

/** Results of a thread that list_work names, the latest; the rest it counts. */
const RESULTS_SHOWN = 5;

/** A thread as `GET /work/overview` lists it: today's fields, and those 026 7.3 adds (`parent`, `state`, `needs`). */
export interface Listed {
  id: string;
  title?: string;
  parent?: string | null;
  parentSession?: string | null;
  state?: string;
  mark?: string;
  needs?: Array<{ id?: string; what?: string }>;
  attention?: string | null;
  /** Them, or how many (start-block.ts). */
  results?: ListedResult[] | number;
  schedules?: ListedSchedule[];
  /** A conversation of the bot that reads the list: whose, when it last spoke, and that it wrote to the bot and was not written to since. */
  conversation?: { key: string; spokeAt?: string | null; waits?: boolean | null } | null;
}

const parentOfRow = (t: Listed) => t.parent ?? t.parentSession ?? null;

/** `sch_… cron "0 9 * * 1-5" Europe/Berlin active, next 2027-01-04T08:00:00.000Z, last run quiet: "Check the …"` */
function scheduleWords(s: ListedSchedule): string {
  const when = s.when.type === 'cron' ? `cron ${JSON.stringify(s.when.cron)} ${s.when.timezone}` : s.when.type === 'at' ? 'once' : `on ${s.when.event}`;
  return `${s.id} ${when} ${s.status}${s.nextAt ? `, next ${s.nextAt}` : ''}${s.lastRun ? `, last run ${s.lastRun}` : ''}: ${JSON.stringify(s.input)}`;
}

/** `pr https://github.com/… "Fix the login" (merged); file notes.md "Notes"` */
function resultWords(results: ListedResult[]): string {
  const shown = results.slice(-RESULTS_SHOWN).map((r) => [r.type, r.ref, r.title && JSON.stringify(r.title), r.state && `(${r.state})`].filter(Boolean).join(' '));
  const more = results.length - shown.length;
  return `${shown.join('; ')}${more ? `; and ${more} earlier` : ''}`;
}

/** One compact line of list_work: id, state, title, parent, open needs, results, schedules. */
export function listRow(t: Listed, me: string): string {
  const parts = [t.id, `[${t.state ?? t.mark ?? 'idle'}]`, JSON.stringify(t.title ?? 'Untitled')];
  if (t.id === me) parts.push('(this thread)');
  const parent = parentOfRow(t);
  if (parent) parts.push(`under ${parent}${parent === me ? ' (you)' : ''}`);
  const needs = Array.isArray(t.needs) ? t.needs.map((n) => `${n.id ?? ''} ${JSON.stringify(n.what ?? '')}`.trim()) : t.attention ? [JSON.stringify(t.attention)] : [];
  if (needs.length) parts.push(`needs: ${needs.join('; ')}`);
  if (Array.isArray(t.results)) {
    if (t.results.length) parts.push(`results: ${resultWords(t.results)}`);
  } else if (t.results) parts.push(`${t.results} result${t.results === 1 ? '' : 's'}`);
  const talk = t.conversation;
  if (talk) parts.push(`your conversation ${JSON.stringify(talk.key)}${talk.spokeAt ? `, last spoke ${talk.spokeAt.slice(0, 16).replace('T', ' ')} UTC` : ''}${talk.waits ? ', wrote to you and was not written to since' : ''}`);
  if (t.schedules?.length) parts.push(`schedules: ${t.schedules.map(scheduleWords).join('; ')}`);
  return parts.join('  ');
}

export async function overview(w: Work): Promise<Listed[]> {
  const r = await w.api.call('GET', '/work/overview');
  return (Array.isArray(r?.threads) ? r.threads : []).filter((t: Listed) => typeof t?.id === 'string');
}

/** The thread the caller is under, as the overview says; null at top level. */
export async function parentOf(w: Work): Promise<string | null> {
  const me = w.session().id;
  const own = (await overview(w)).find((t) => t.id === me);
  return own ? parentOfRow(own) : null;
}

/** A refusal of a move that the person may still make: their own choice, or a thread out of the caller's reach. */
const proposable = (e: unknown, other: boolean) =>
  e instanceof CloudError && (e.code === 'refused' ? e.reason === 'user_set' || e.reason === 'marked' : other && ['not_found', 'forbidden'].includes(e.code));

type ToEnd = { thread: string; outcome: string };

/** Marks threads under the caller Done in one write, so one Undo, and offers the person those that are theirs to end; what happened to each, in a line. */
async function endAll(w: Work, threads: ToEnd[], key: (part?: string) => string): Promise<{ line: string; failed: boolean }[]> {
  const out: { line: string; failed: boolean }[] = [];
  const failed = (n: number, why: unknown) => {
    out[n] = { line: `${threads[n]!.thread}: not marked Done: ${refusal(why)}`, failed: true };
  };
  const asked: { n: number; sid: string; outcome: string }[] = [];
  for (const [n, { thread, outcome }] of threads.entries()) {
    try {
      const sid = await sessionOf(w, thread);
      if (sid === w.session().id) throw new Error('this is your own thread; say it is finished with propose_done');
      asked.push({ n, sid, outcome });
    } catch (e) {
      failed(n, e);
    }
  }
  if (!asked.length) return out;
  const reply = await mutate(w, 'work.done', { items: asked.map(({ sid, outcome }) => ({ sid, outcome })) }, { key: key() });
  const items = (reply?.value as MutationValues['work.done'] | undefined)?.items ?? [];
  for (const [i, { n, sid, outcome }] of asked.entries()) {
    const { result, reason = '' } = items[i] ?? {};
    const theirs = THEIRS_TO_END[reason];
    if (result === 'done') out[n] = { line: `${sid}: Done.`, failed: false };
    else if (result === 'already') out[n] = { line: `${sid}: was Done already.`, failed: false };
    else if (!theirs) failed(n, new Error(NOT_ENDED[reason] ?? (reason || 'the server did not say what came of it; list_work shows its state')));
    else {
      try {
        await mutate(w, 'proposal.create', { proposalId: mintId('prp'), kind: 'done', target: sid, what: outcome, args: { outcome } }, { key: key(`${n}propose`) });
        out[n] = { line: `${sid}: not Done yet, offered to the person: ${theirs}. It is Done when they accept.`, failed: false };
      } catch (e) {
        failed(n, e);
      }
    }
  }
  return out;
}

export function reachTools(w: Work, start?: Pick<StartBlock, 'is'>): CalvinTool[] {
  const own = () => w.session().id;
  const thisOr = (thread?: string) => (thread?.trim() ? sessionOf(w, thread) : Promise.resolve(own()));
  const tools = [
    tool(
      'list_work',
      `The threads you can see, one line each: id, state, title, the thread it is under, open needs (nd_… and what), results (what each is, its link or path, and its state, such as whether a pull request is merged) and schedules (sch_…). ${LIST_PAGE} a page. Read it before placing, telling or starting something.`,
      { page: z.number().int().min(1).optional().describe('The page, from 1') },
      ({ page = 1 }) =>
        answer('could not list the work', async () => {
          const me = own();
          const rows = await overview(w);
          const pages = Math.max(1, Math.ceil(rows.length / LIST_PAGE));
          if (page > pages) return `No page ${page}: ${rows.length} threads, ${pages} page${pages === 1 ? '' : 's'}.`;
          const from = (page - 1) * LIST_PAGE;
          const shown = rows.slice(from, from + LIST_PAGE);
          const head = rows.length ? `Threads ${from + 1}-${from + shown.length} of ${rows.length}${page < pages ? `; page ${page + 1} has more` : ''}.` : 'No threads.';
          return [head, ...shown.map((t) => listRow(t, me))].join('\n');
        }),
    ),
    tool(
      'place_thread',
      'Move this thread, or a thread under it, under another thread (`under`: its id), or to the top level (`under: "top"`). ' +
        'Where a person placed it, or it is not yours to move, this proposes the move to the person instead.',
      {
        thread: z.string().optional().describe('The thread to move: a session id (cs_…) or its link; omit for this thread'),
        under: z.string().describe('The thread it goes under (cs_…), or "top"'),
      },
      ({ thread, under }, call) =>
        answer('not placed', async () => {
          const sid = await thisOr(thread);
          const parent = await underOf(w, under);
          const where = parent ? `under ${parent}` : 'to the top level';
          try {
            await mutate(w, 'thread.place', { sid, parent }, { key: keyOf(call) });
            return `Moved ${sid} ${where}.`;
          } catch (e) {
            if (!proposable(e, sid !== own())) throw e;
            await mutate(w, 'proposal.create', { proposalId: mintId('prp'), kind: 'move', target: sid, what: `Move this thread ${where}`, args: { parent } }, { key: keyOf(call, 'propose') });
            return `Proposed to the person: move ${sid} ${where}. It moves when they accept.`;
          }
        }),
    ),
    tool(
      'rename',
      `Rename this thread, or a thread under it. ${NAME_RULE} A title a person set stays: the refusal says so.`,
      { thread: z.string().optional().describe('The thread: a session id (cs_…) or its link; omit for this thread'), title: z.string().min(1).max(200) },
      ({ thread, title }, call) =>
        answer('not renamed', async () => {
          const sid = await thisOr(thread);
          await mutate(w, 'thread.rename', { sid, title }, { key: keyOf(call) });
          return `Renamed ${sid}.`;
        }),
    ),
    tool(
      'tell_thread',
      'Send a message to a thread under you, as a turn there: it steers the thread if it is working. Or to the thread you are under, your parent: what it would know, a finding, a blocker. It is read when the receiver next looks. ' +
        'The person sees the first line of `message` in that thread, under this thread\'s name, and opens the rest only if they want it: make it the point, one short plain sentence that is enough alone. ' +
        'Then only what the other agent needs to act; long detail goes in a file or your Doc, with its path or link.',
      { thread: z.string().describe('The thread: a session id (cs_…) or its link'), message: z.string().min(1).max(100_000) },
      ({ thread, message }, call) =>
        answer('not told', async () => {
          const sid = await sessionOf(w, thread);
          const up = sid === (await parentOf(w));
          await w.api.call('POST', `/sessions/${sid}/turns`, { body: { input: message, ifBusy: up && start?.is !== 'conversation' ? 'queue' : 'steer' }, key: keyOf(call) });
          return up ? `Told ${sid}, the thread you are under.` : `Told ${sid}.`;
        }),
    ),
    tool('stop_thread', 'Stop what a thread under you is doing now. It keeps its work and can be told to go on.', { thread: z.string().describe('The thread: a session id (cs_…) or its link') }, ({ thread }, call) =>
      answer('not stopped', async () => {
        const sid = await sessionOf(w, thread);
        await w.api.call('POST', `/sessions/${sid}/interrupt`, { body: {}, key: keyOf(call) });
        return `Stopped ${sid}.`;
      }),
    ),
    tool(
      'set_bot',
      'Make this thread a bot, when the person asks for one: it does not end, keeps what it knows in its Doc, and talks with people in conversations of its own beneath it. ' +
        'Never on your own initiative. Only a top-level thread can be a bot: from a thread under another, start one with start_thread and `under: "top"`, then call this with its id. ' +
        '`bot: false` makes it an ordinary thread again; nothing else of it changes.',
      {
        thread: z.string().optional().describe('Omit for this thread, or a top-level thread you started: a session id (cs_…) or its link'),
        bot: z.boolean().describe('true: a bot; false: an ordinary thread'),
      },
      ({ thread, bot }, call) =>
        answer('not changed', async () => {
          const sid = await thisOr(thread);
          await mutate(w, 'thread.bot', { sid, bot }, { key: keyOf(call) }).catch(
            explain({
              not_top: 'only a top-level thread can be a bot, and this one is under another. Start one with start_thread and under: "top", then call set_bot with its id',
              user_set: `a person ${bot ? 'made this an ordinary thread' : 'made this a bot'}, so it is theirs to change; ask them`,
              not_found: 'you can set this on your own thread and on a top-level thread you started, not on another',
            }),
          );
          return `${sid === own() ? 'This thread' : sid} is ${bot ? 'a bot now: it does not end, and the person finds it under Bots' : 'an ordinary thread now'}.`;
        }),
    ),
    tool(
      'mark_done',
      'Mark threads under you Done, as many as you name in one call: when the person asks you to clean them up, or when one you started is finished with and you have what matters from it. ' +
        'Each closes the threads under it too. The person undoes a whole call at once, so name together what belongs together; reopen_thread takes back one. One that a person started, placed or reopened, or that waits on them, is offered to them instead, to mark Done themselves. ' +
        'Never this thread: that is propose_done.',
      {
        threads: z
          .array(z.object({ thread: z.string().describe('A session id (cs_…) or its link'), outcome: z.string().min(1).max(500).describe('What came of it, in one line, which they read on the thread') }))
          .min(1)
          .max(DONE_MAX),
      },
      async ({ threads }, call) => {
        try {
          const ended = await endAll(w, threads, (part) => keyOf(call, part));
          return said(ended.map((e) => e.line).join('\n'), ended.every((e) => e.failed));
        } catch (e) {
          return said(`not marked Done: ${refusal(e)}`, true);
        }
      },
    ),
    tool(
      'reopen_thread',
      'Open again a thread under you that you marked Done, when that was wrong or there is more for it to do. The Done threads above it open too; those under it stay Done, so reopen each you need. ' +
        'Only what you ended yourself: one the person ended is theirs to reopen. It does nothing until you tell_thread it what to do.',
      { thread: z.string().describe('The thread: a session id (cs_…) or its link') },
      ({ thread }, call) =>
        answer('not reopened', async () => {
          const sid = await sessionOf(w, thread);
          await mutate(w, 'thread.reopen', { sid }, { key: keyOf(call) }).catch(explain(NOT_REOPENED));
          return `${sid} is open.`;
        }),
    ),
  ];
  return tools as CalvinTool[];
}
