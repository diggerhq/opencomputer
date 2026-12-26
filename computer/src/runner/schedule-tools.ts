// The tools a thread sets and changes its schedules with (design 027 10.1):
// `schedule`, and `schedule_edit`. Each is one mutation of the public API
// (work.ts), as the other tools on the work are; Org decides what applies.
//
// Invariants: a schedule is set on the caller's own thread only; a refusal is
// told, never worked around; what the model reads back is what Org stored,
// with the next time in the schedule's own timezone.

import { z } from 'zod';
import type { ActionInput, MutationArgs, ScheduleValue, WhenInput } from './mutation-table.js';
import { overview, type ListedSchedule } from './reach-tools.js';
import { tool, type CalvinTool } from './tool.js';
import { answer, keyOf, mutate, type Work } from './work.js';

const INSTANT = 'an instant with its offset, e.g. 2027-01-04T09:00:00+01:00';

const when = z.discriminatedUnion('type', [
  z.object({ type: z.literal('at'), at: z.string().describe(`Once, at ${INSTANT}`) }),
  z.object({
    type: z.literal('cron'),
    cron: z.string().describe('Repeating: five fields (minute hour day-of-month month day-of-week), e.g. "0 9 * * 1-5"; at most every 15 minutes'),
    timezone: z.string().describe("The person's timezone as an IANA name, e.g. Europe/Berlin. Ask once if you do not know it."),
  }),
  z.object({
    type: z.literal('event'),
    event: z.enum(['pull_request.merged', 'pull_request.closed']),
    resultId: z.string().describe("The pull request's result id on this thread (res_…, from add_result)"),
  }),
]);
const input = z.string().min(1).max(10_000);
const action = z.enum(['thread', 'here']);

/** The tools say "thread" for what the API calls a session, and "here" for a turn in this one. */
const actionInput = (a: z.infer<typeof action>): ActionInput => ({ type: a === 'thread' ? 'session' : 'turn' });

/** A trigger as the model wrote it, which it can check against what was asked. */
const trigger = (w: WhenInput): string => (w.type === 'at' ? `once at ${w.at}` : w.type === 'cron' ? `cron "${w.cron}" ${w.timezone}` : `when ${w.resultId} is ${w.event === 'pull_request.merged' ? 'merged' : 'closed'}`);

function nextTime(s: Pick<ScheduleValue, 'when' | 'nextAt'>): string {
  if (!s.nextAt) return '';
  if (s.when.type !== 'cron') return ` Next: ${s.nextAt}.`;
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: s.when.timezone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(s.nextAt));
  return ` Next: ${local} (${s.when.timezone}).`;
}

/** What Org stored, in a line. */
const told = (s: ScheduleValue): string => `${s.id} is ${s.status}: ${trigger(s.when)}, ${s.action.type === 'session' ? 'each run in a new thread under this one' : 'as a turn in this thread'}.${nextTime(s)}`;

/** The thread a schedule the caller can see is on: its own, or, in a run, the one it was started from. */
async function threadOfSchedule(w: Work, id: string): Promise<string> {
  const on = (await overview(w)).find((t) => t.schedules?.some((s: ListedSchedule) => s.id === id));
  if (!on) throw new Error(`no schedule ${id} that has not ended is on a thread you can see (list_work names them)`);
  return on.id;
}

export function scheduleTools(w: Work): CalvinTool[] {
  const tools = [
    tool(
      'schedule',
      'Have work done later, repeatedly, or when a pull request of this thread is merged or closed: when the person asks for it ("every weekday at 9", "look again in an hour", "tell me when it merges"), ' +
        'or when you would otherwise wait. It runs whether or not anyone is here; never poll, sleep or keep a turn open to wait. ' +
        '`action`: "thread" starts a new thread under this one for each run, which knows only `input` and the Doc; "here" is a turn in this thread. Default "here" for one time (`at`), "thread" otherwise. ' +
        'A run that finds nothing to report closes itself and tells nobody. When a run is to compare with last time, look now and write what you saw in the Doc, so the first run has something to compare with. ' +
        'Then tell the person in one line what will happen and when it is next. Not available in a run.',
      {
        when: when.describe('When it runs'),
        input: input.describe('The instruction for each run, complete by itself: what to look at, what to compare it with, what the person wants to hear about and what they do not'),
        action: action.optional().describe('Where each run happens'),
        endsAt: z.string().optional().describe(`When it stops for good, if the person said so: ${INSTANT}`),
      },
      (a, call) =>
        answer('not scheduled', async () => {
          const args: MutationArgs['schedule.set'] = {
            sid: w.session().id,
            when: a.when,
            input: a.input,
            action: actionInput(a.action ?? (a.when.type === 'at' ? 'here' : 'thread')),
            ...(a.endsAt ? { endsAt: a.endsAt } : {}),
          };
          const r = await mutate(w, 'schedule.set', args, { key: keyOf(call) });
          return told(r.value);
        }),
      { alwaysLoad: true },
    ),
    tool(
      'schedule_edit',
      'Change a schedule of this thread (give only what changes), pause it, make it active again, or end it for good. In a run, only pause or end the schedule that started it: end it when it has done its job. ' +
        'A schedule the person set or changed is theirs: you may pause or end it when they ask, not change it.',
      {
        schedule: z.string().regex(/^sch_[0-9a-z]+$/).describe("The schedule's id (sch_…)"),
        when: when.optional(),
        input: input.optional(),
        action: action.optional(),
        endsAt: z.string().nullable().optional().describe(`${INSTANT}; null for no end`),
        status: z.enum(['active', 'paused', 'ended']).optional(),
      },
      ({ schedule, status, action, ...change }, call) =>
        answer('not changed', async () => {
          const fields = { ...change, ...(action ? { action: actionInput(action) } : {}) };
          if (status === 'ended' && Object.keys(fields).length) throw new Error('end it, or change it: an ended schedule never runs again');
          const at = { sid: await threadOfSchedule(w, schedule), scheduleId: schedule };
          const r =
            status === 'ended'
              ? await mutate(w, 'schedule.end', at, { key: keyOf(call) })
              : await mutate(w, 'schedule.change', { ...at, ...fields, ...(status ? { status } : {}) }, { key: keyOf(call) });
          return status === 'ended' ? `Ended ${schedule}.` : told(r.value);
        }),
    ),
  ];
  return tools as unknown as CalvinTool[];
}
