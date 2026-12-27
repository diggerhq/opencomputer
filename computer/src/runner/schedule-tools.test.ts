import { describe, expect, it } from 'vitest';
import type { CloudCall } from './cloud.js';
import { listRow } from './reach-tools.js';
import { scheduleTools } from './schedule-tools.js';
import { invoke } from './tool.js';
import type { Work } from './work.js';

const RUN = 'cs_0000000000000001';
const HOME = 'cs_0000000000000002';
const SCH = 'sch_0000000000000001';
const cron = { type: 'cron' as const, cron: '0 9 * * 1-5', timezone: 'Europe/Berlin' };

function rig(threads: unknown[] = []) {
  const calls: Array<{ method: string; path: string; o?: CloudCall }> = [];
  const w: Work = {
    api: {
      call: async (method, path, o) => {
        if (method === 'GET') return { threads };
        calls.push({ method, path, o });
        const b = o?.body as Record<string, unknown>;
        return { value: { id: SCH, when: cron, action: { type: 'session' }, input: '', status: 'active', nextAt: '2027-01-04T08:00:00.000Z', ...b } };
      },
    },
    session: () => ({ id: RUN }),
    role: () => null,
  };
  const tools = Object.fromEntries(scheduleTools(w).map((t) => [t.name, t]));
  return { calls, run: async (name: string, args: unknown) => (await invoke(tools[name]!, args, { id: 'toolu_1' })).content[0]!.text };
}

describe('schedule', () => {
  it('sets one on the caller, in a new thread each time unless it is for one time, and says when it is next where the person is', async () => {
    const t = rig();
    expect(await t.run('schedule', { when: cron, input: 'Check the build' })).toBe(
      `${SCH} is active: cron "0 9 * * 1-5" Europe/Berlin, each run in a new thread under this one. Next: Monday, 4 January 2027 at 09:00 (Europe/Berlin).`,
    );
    await t.run('schedule', { when: { type: 'at', at: '2027-01-04T09:00:00+01:00' }, input: 'Look again' });
    expect(t.calls).toMatchObject([
      { method: 'POST', path: `/work/threads/${RUN}/schedules`, o: { body: { when: cron, input: 'Check the build', action: { type: 'session' } }, key: 'toolu_1' } },
      { o: { body: { action: { type: 'turn' } } } },
    ]);
  });
});

describe('schedule_edit', () => {
  const line = { id: SCH, when: cron, status: 'active', nextAt: null, lastRun: 'quiet', input: 'Check the build' };

  it('ends, from a run, the schedule of the thread it was started from', async () => {
    const t = rig([{ id: HOME, schedules: [line] }, { id: RUN, parent: HOME }]);
    expect(await t.run('schedule_edit', { schedule: SCH, status: 'ended' })).toBe(`Ended ${SCH}.`);
    expect(t.calls).toMatchObject([{ path: `/work/threads/${HOME}/schedules/${SCH}/end` }]);
  });

  it('says so, and sends nothing, for a schedule it cannot see or an end with a change', async () => {
    const t = rig([{ id: HOME, schedules: [line] }]);
    expect(await t.run('schedule_edit', { schedule: 'sch_0000000000000009', status: 'paused' })).toMatch(/^not changed: no schedule sch_0000000000000009/);
    expect(await t.run('schedule_edit', { schedule: SCH, status: 'ended', input: 'x' })).toMatch(/^not changed: end it, or change it/);
    expect(t.calls).toEqual([]);
  });

  it('is named by list_work', () => {
    expect(listRow({ id: HOME, title: 'Build', schedules: [line] }, HOME)).toBe(
      `${HOME}  [idle]  "Build"  (this thread)  schedules: ${SCH} cron "0 9 * * 1-5" Europe/Berlin active, last run quiet: "Check the build"`,
    );
  });
});
