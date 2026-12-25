import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ScriptRunner } from '../../workspaces/script-runner.js';
import { mounts } from './mounts.js';
import type { AsRunner } from './podman.js';
import type { Bind } from './podman-args.js';
import { sandboxPrune } from './prune.js';
import { type SandboxRecord, sandboxRecords } from './records.js';
import { threadLocks } from './thread-lock.js';
import { sandboxUses } from './use.js';

const DAY = 24 * 3600e3;
const ID = '00aa11bb22cc33dd';
const repos = { alpha: { branch: 'sp/C1-1-1', from: 'origin/main', base: 'abc' }, beta: { branch: 'sp/C1-1-1', from: 'origin/main', base: 'abc' } };
const CLEAN = '1\tok\tclean\t0\tsp/C1-1-1\t/x\n2\tok\tclean\t0\tsp/C1-1-1\t/y\n';

/** One person's stopped thread, last used `usedDaysAgo` days ago, with two worktrees. Everything done is in `log`, in order. */
function rig(o: { usedDaysAgo?: number; state?: string | Error; running?: () => boolean; remove?: boolean; repos?: SandboxRecord['repos'] | null; during?: () => void;
  /** Called at each Podman call and at Remove. */
  at?: (what: string) => unknown; rm?: Error; captured?: (r: SandboxRecord, since: number) => Promise<string | undefined> } = {}) {
  const data = mkdtempSync(path.join(os.tmpdir(), 'sp-prune-'));
  const log: string[] = [];
  const helped: { person: string; binds?: Bind[]; args: string[] }[] = [];
  const locks = threadLocks();
  const as: AsRunner = { settled: async () => {}, run: async () => '', podman: async (args) => {
    log.push(`podman ${args.join(' ').replaceAll(data, '')}`);
    await o.at?.(args[0]);
    if (o.rm && args[0] === 'unshare') throw o.rm;
    return '';
  } };
  const m = mounts({ as, root: '/opt/r1', dataDir: data });
  const records = sandboxRecords(path.join(data, 'records'));
  const real = records.delete;
  records.delete = (id) => (log.push(`record deleted ${id}`), real(id));
  const used = Date.now() - (o.usedDaysAgo ?? 15) * DAY;
  const record: SandboxRecord = { id: ID, person: 'pat', key: 'C1:1.1', createdAt: '', usedAt: new Date(used).toISOString(), ...(o.repos !== null && { repos: o.repos ?? repos }) };
  records.write(record);
  mkdirSync(m.workspace(record), { recursive: true });
  const helper = (person: string, binds?: Bind[]): ScriptRunner => ({
    clones: '/clones', workspace: () => '/workspace',
    run: async (script, args) => {
      helped.push({ person, binds, args: [script, ...args] });
      log.push(script);
      if (script !== 'ws-inspect.sh') return '';
      o.during?.();
      if (o.state instanceof Error) throw o.state;
      return o.state ?? CLEAN;
    },
  });
  let clock = Date.now();
  const uses = sandboxUses({ as, records, workspace: m.workspace, unitActive: async () => false });
  const p = sandboxPrune({
    claim: uses.claim,
    as, records, mounts: m, helper, locks, running: o.running ?? (() => false), lastUsed: async (r) => Date.parse(r.usedAt),
    remove: async (id) => (log.push(`remove ${id}`), o.at?.('remove'), o.remove ?? true), deleteRun: async (id) => (log.push(`run deleted ${id}`), true), now: () => clock,
    captured: o.captured,
  });
  return { p, uses, log, helped, record, records, m, data, locks, later: (ms: number) => void (clock += ms) };
}

describe('pruning a sandboxed thread (work 103, Prune)', () => {
  it('clean and pushed: Remove, the workspace and its registries, the branch, the run directory, and the record last', async () => {
    const t = rig();
    expect(await t.p.pruneIdle('pat')).toEqual([]);
    expect(t.log).toEqual([
      'ws-inspect.sh', `remove ${ID}`, 'podman unshare rm -rf -- /people/pat/sessions/C1-1-1 /people/pat/wt/C1-1-1', 'ws-forget.sh', `run deleted ${ID}`, `record deleted ${ID}`,
    ]);
    expect(t.records.get(ID)).toBeUndefined();
    const [inspect, forget] = t.helped;
    expect(inspect.args).toEqual(['ws-inspect.sh', '--only=state', '/clones', '/workspace', 'alpha', 'beta']);
    expect(inspect.binds).toEqual([
      { src: t.m.workspace(t.record), dst: '/workspace', ro: true },
      { src: t.m.registry(t.record, 'alpha'), dst: '/clones/alpha/.git/worktrees' },
      { src: t.m.registry(t.record, 'beta'), dst: '/clones/beta/.git/worktrees' },
    ]);
    expect(forget).toEqual({ person: 'pat', binds: undefined, args: ['ws-forget.sh', '/clones', 'sp/C1-1-1', 'alpha', 'beta'] });
  });

  it('not clean: only the container goes, and the reason is reported', async () => {
    const t = rig({ state: '1\tok\tdirty\t0\tsp/C1-1-1\t/x\n2\tok\tclean\t2\tsp/C1-1-1\t/y\n' });
    expect(await t.p.pruneIdle('pat')).toEqual([{ name: 'sessions/C1-1-1', problem: 'idle beyond retention, kept: alpha has uncommitted changes, beta has 2 unpushed commits' }]);
    expect(t.log).toEqual(['ws-inspect.sh', `podman rm --force sp-runner-${ID}`]);
    expect(t.records.get(ID)).toBeDefined();
    expect(existsSync(t.m.workspace(t.record))).toBe(true);
  });

  it('a count git could not make keeps the thread too', async () => {
    const t = rig({ state: '1\tok\tclean\t-1\tsp/C1-1-1\t/x\n2\tok\tclean\t0\tsp/C1-1-1\t/y\n' });
    expect((await t.p.pruneIdle('pat'))[0].problem).toContain('alpha: cannot count unpushed commits');
    // Only a number of digits is a count: a field that is empty, missing, or anything else keeps the thread.
    for (const field of ['', 'NaN', 'none', '1e2', ' 0', '0x0']) {
      const odd = rig({ state: `1\tok\tclean\t${field}\tsp/C1-1-1\t/x\n2\tok\tclean\t0\tsp/C1-1-1\t/y\n` });
      expect((await odd.p.pruneIdle('pat'))[0]?.problem, JSON.stringify(field)).toContain('alpha: cannot count unpushed commits');
      expect(odd.records.get(ID)).toBeDefined();
    }
    const short = rig({ state: '1\tok\tclean\n2\tok\tclean\t0\tsp/C1-1-1\t/y\n' });
    expect((await short.p.pruneIdle('pat'))[0]?.problem).toContain('alpha: cannot count unpushed commits');
  });

  it('a thread whose files somebody reads, or read since git was asked, is left whole; while one is removed nobody enters it (C13)', async () => {
    // A `/files` script that runs while the turn comes.
    const reading = rig();
    const use = await reading.uses.enter(ID);
    expect(await reading.p.pruneIdle('pat')).toEqual([]);
    expect(reading.log).toEqual(['ws-inspect.sh']);
    // One that ran, and may have written, after git said the thread was clean.
    let t: ReturnType<typeof rig>;
    const wrote = (t = rig({ during: () => void t.uses.enter(ID).then((u) => u.leave()) }));
    expect(await wrote.p.pruneIdle('pat')).toEqual([]);
    expect(wrote.log).toEqual(['ws-inspect.sh']);
    expect(wrote.records.get(ID)).toBeDefined();
    // Left: the next pass prunes.
    use.leave();
    await new Promise((r) => setTimeout(r, 5));
    const refused: unknown[] = [];
    const gone = (t = rig({ at: (what) => what === 'remove' && t.uses.enter(ID).catch((e) => refused.push(e.message)) }));
    expect(await gone.p.pruneIdle('pat')).toEqual([]);
    expect(gone.records.get(ID)).toBeUndefined();
    expect(refused).toEqual([expect.stringMatching(/being cleaned up/)]);
  });

  it('a kept thread is reported at every pass, and asked about again only after an hour or a use', async () => {
    const t = rig({ state: '1\tok\tdirty\t0\tb\t/x\n2\tok\tclean\t0\tb\t/y\n' });
    await t.p.pruneIdle('pat');
    expect(await t.p.pruneIdle('pat')).toHaveLength(1);
    expect(t.log.filter((l) => l === 'ws-inspect.sh')).toHaveLength(1);
    t.later(3600e3);
    expect(await t.p.pruneIdle('pat')).toHaveLength(1);
    expect(t.log.filter((l) => l === 'ws-inspect.sh')).toHaveLength(2);
  });

  it('leaves a thread used within the retention, one with a runner, and another person\'s', async () => {
    for (const t of [rig({ usedDaysAgo: 13 }), rig({ running: () => true })]) {
      expect(await t.p.pruneIdle('pat')).toEqual([]);
      expect(t.log).toEqual([]);
    }
    const other = rig();
    await other.p.pruneIdle('quinn');
    expect(other.log).toEqual([]);
  });

  it('a thread that got a runner, or was used, while git was asked is left whole', async () => {
    let running = false;
    const t = rig({ running: () => running, during: () => void (running = true) });
    expect(await t.p.pruneIdle('pat')).toEqual([]);
    expect(t.log).toEqual(['ws-inspect.sh']);
    const used = rig({ during: () => used.records.write({ ...used.record, usedAt: new Date().toISOString() }) });
    expect(await used.p.pruneIdle('pat')).toEqual([]);
    expect(used.log).toEqual(['ws-inspect.sh']);
  });

  it('a start that arrives while a thread is removed waits until all of it went, the record too', async () => {
    let started: Promise<unknown> | undefined;
    const t = rig({ at: (what) => what === 'remove' && (started = t.locks.run('pat', 'C1:1.1', async () => void t.log.push(`start finds ${t.records.find('pat', 'C1:1.1')?.id ?? 'no record'}`))) });
    await t.p.pruneIdle('pat');
    await started;
    expect(t.log.slice(-3)).toEqual([`run deleted ${ID}`, `record deleted ${ID}`, 'start finds no record']);
  });

  it('a start that arrives while a kept thread\'s container is removed waits for that', async () => {
    let started: Promise<unknown> | undefined;
    const t = rig({ state: '1\tok\tdirty\t0\tb\t/x\n2\tok\tclean\t0\tb\t/y\n', at: async (what) => {
      if (what !== 'rm') return;
      started = t.locks.run('pat', 'C1:1.1', async () => void t.log.push('start'));
      await new Promise((r) => setTimeout(r, 10));
      t.log.push('rm ended');
    } });
    await t.p.pruneIdle('pat');
    await started;
    expect(t.log).toEqual(['ws-inspect.sh', `podman rm --force sp-runner-${ID}`, 'rm ended', 'start']);
  });

  it('a thread that is starting when its turn comes is left whole: nothing is removed while a start has the turn', async () => {
    // The start took the turn while git was asked, and writes its record as every start does.
    let end!: () => void;
    const t = rig({ during: () => void t.locks.run('pat', 'C1:1.1', () => new Promise<void>((r) => (end = () => (t.records.write({ ...t.record, usedAt: new Date().toISOString() }), r())))) });
    const done = t.p.pruneIdle('pat');
    await new Promise((r) => setTimeout(r, 20));
    expect(t.log).toEqual(['ws-inspect.sh']);
    end();
    expect(await done).toEqual([]);
    expect(t.log).toEqual(['ws-inspect.sh']);
  });

  it('a removal that fails half way leaves a record without `repos`: the next start prepares the workspace again, and the next pass goes on', async () => {
    const t = rig({ rm: new Error('rm: timed out') });
    expect((await t.p.pruneIdle('pat'))[0].problem).toContain('prune failed: rm: timed out');
    expect(t.records.get(ID)).toBeDefined();
    expect(t.records.get(ID)?.repos).toBeUndefined();
    expect(t.records.get(ID)?.usedAt).toBe(t.record.usedAt);
  });

  it('a failed inspection or a failed Remove keeps everything, says so, and is tried again at the next pass', async () => {
    const t = rig({ state: new Error('helper timed out') });
    expect(await t.p.pruneIdle('pat')).toEqual([{ name: 'sessions/C1-1-1', problem: 'idle beyond retention, kept: prune failed: helper timed out' }]);
    await t.p.pruneIdle('pat');
    expect(t.log).toEqual(['ws-inspect.sh', 'ws-inspect.sh']);
    const stuck = rig({ remove: false });
    expect((await stuck.p.pruneIdle('pat'))[0].problem).toContain('prune failed: its container or its home was not removed');
    expect(stuck.log).toEqual(['ws-inspect.sh', `remove ${ID}`]);
    expect(stuck.records.get(ID)).toBeDefined();
  });

  it('a thread with no repositories has nothing git could say: it goes, and no branch is forgotten', async () => {
    const t = rig({ repos: null });
    expect(await t.p.pruneIdle('pat')).toEqual([]);
    expect(t.log).toEqual([`remove ${ID}`, 'podman unshare rm -rf -- /people/pat/sessions/C1-1-1 /people/pat/wt/C1-1-1', `run deleted ${ID}`, `record deleted ${ID}`]);
  });

  it('a branch the host did not make is not forgotten', async () => {
    const t = rig({ repos: { alpha: { branch: 'main', from: 'origin/main', base: 'abc' } }, state: '1\tok\tclean\t0\tmain\t/x\n' });
    await t.p.pruneIdle('pat');
    expect(t.log).not.toContain('ws-forget.sh');
    expect(t.records.get(ID)).toBeUndefined();
  });

  describe('work 183: work captured in the thread mirror', () => {
    const DIRTY = '1\tok\tdirty\t0\tsp/C1-1-1\t/x\n2\tok\tclean\t2\tsp/C1-1-1\t/y\n';
    const withFlag = async (f: () => Promise<void>) => {
      process.env.SP_PRUNE_CAPTURED = '1';
      try { await f(); } finally { delete process.env.SP_PRUNE_CAPTURED; }
    };

    it('prunes a thread with work on no remote once its snapshot is verified, asked since its last use', async () => withFlag(async () => {
      const asked: number[] = [];
      const t = rig({ state: DIRTY, captured: async (_r, since) => (asked.push(since), undefined) });
      expect(await t.p.pruneIdle('pat')).toEqual([]);
      expect(asked).toEqual([Date.parse(t.record.usedAt)]);
      expect(t.log).toContain(`record deleted ${ID}`);
    }));

    it('keeps it, saying why, when the snapshot is not verified or verifying throws', async () => withFlag(async () => {
      const t = rig({ state: DIRTY, captured: async () => "alpha's snapshot failed: fatal: no" });
      expect((await t.p.pruneIdle('pat'))[0].problem).toBe("idle beyond retention, kept: alpha has uncommitted changes, beta has 2 unpushed commits; not in the thread mirror: alpha's snapshot failed: fatal: no");
      const u = rig({ state: DIRTY, captured: async () => { throw new Error('boom'); } });
      expect((await u.p.pruneIdle('pat'))[0].problem).toContain('not in the thread mirror: snapshot not verified: boom');
      expect(u.log).not.toContain(`record deleted ${ID}`);
    }));

    it('without SP_PRUNE_CAPTURED=1 the mirror is not asked and the thread is kept', async () => {
      let asked = false;
      const t = rig({ state: DIRTY, captured: async () => ((asked = true), undefined) });
      expect((await t.p.pruneIdle('pat'))[0].problem).toContain('alpha has uncommitted changes');
      expect(asked).toBe(false);
    });
  });
});
