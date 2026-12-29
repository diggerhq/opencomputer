import type net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunnerSpec, SessionSpec } from '../../protocol.js';
import type { RunnerApi } from '../../protocol-api.js';
import { createTelemetry } from '../../telemetry/emitter.js';
import { storageNames } from '../../workspaces/clones.js';
import { sandboxRecords } from './records.js';
import { type SpareDeps, sandboxSpares } from './spares.js';
import { threadLocks } from './thread-lock.js';

const owner = { id: 'usr_pat', dir: 'pat', gitName: 'Pat', gitEmail: 'pat@example.com' };
const thread = (key: string, sessionId: string): SessionSpec => ({
  sessionId, storage: storageNames({ key }), owner, title: 't', mode: 'default', sdkSessionId: 'old',
  origin: { type: 'slack', slack: { teamId: 'T1', channelId: 'C1', channelName: null, threadTs: '1.1', url: null } },
  delivery: { generation: 1, mode: 'slack', team: 'T1', channel: 'C1', threadTs: '1.1', buttonAddress: key },
});
const spec = thread('C1:1.1', 'cs_0000000000000001');
const sock = { destroyed: false, destroy: () => {} } as unknown as net.Socket;

function rig(o: { settleMs?: number; deferMs?: number; fail?: Partial<Record<'create' | 'up' | 'pid' | 'mount' | 'prepare' | 'mint', Error>>; dial?: () => Promise<net.Socket | undefined>; api?: boolean; stays?: boolean; unbound?: boolean } = {}) {
  const log: string[] = [];
  /** What the model proxy was asked, with how much of `log` there was then. */
  const proxy: string[] = [];
  const ups: { rs: RunnerSpec; record: unknown; mount: unknown }[] = [];
  const tm = createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} });
  const records = sandboxRecords(mkdtempSync(path.join(tmpdir(), 'records-')));
  const runs = mkdtempSync(path.join(tmpdir(), 'run-'));
  const runRoot = (id: string) => path.join(runs, id);
  const step = async <T>(name: string, v: T): Promise<T> => {
    log.push(name.replaceAll(runs, 'RUN'));
    const e = o.fail?.[name.split(' ')[0] as 'create'];
    if (e) throw e;
    return v;
  };
  const locks = threadLocks();
  const d: SpareDeps = {
    tm, records, locks, runRoot, version: 'v9',
    models: {
      spare: async (id) => {
        proxy.push(`spare ${id} after ${log.length}`);
        if (o.unbound) throw new Error('not bound');
      },
      closed: (id) => void proxy.push(`closed ${id}`),
    },
    deleteRun: async (id) => (rmSync(runRoot(id), { recursive: true, force: true }), step(`deleteRun ${id}`, true)),
    containers: {
      create: async (id) => (mkdirSync(runRoot(id), { recursive: true }), writeFileSync(path.join(runRoot(id), 'boot.env'), ''), step(`create ${id}`, 11)),
      up: async (id, rs, record, mount) => {
        ups.push({ rs, record, mount });
        return step(`up ${id}`, { pid: 5, startMs: 33, tokens: { close: () => void log.push('tokens closed') } });
      },
      pid: (id) => step(`pid ${id}`, 7),
      rewriteDefinition: (id) => void log.push(`definition ${id} of ${records.get(id)?.person}`),
      remove: (id) => step(`remove ${id}`, !o.stays),
      stop: (id, seconds) => step(`stop ${id} ${seconds}`, undefined),
      diagnose: async () => 'boom',
    },
    mint: async (s, id, run) => (await step(`mint ${id} ${run} sdk=${s.sdkSessionId ?? '-'}`, 0), o.api ? ({ journal: '/data/journals/s1/journal.jsonl', token: 'tok' } as RunnerApi) : undefined),
    workspace: {
      repos: () => ['hello'],
      there: (_person, dir) => dir === 'C9-legacy', // ONE-TIME systemd->podman migration (work 103): a `systemd` fork
      dirs: async (r, names) => void log.push(`dirs ${r.key} ${names.join(',')}`),
      binds: (r, names, journal) => [{ src: `ws:${r.key}`, dst: '/workspace' }, ...names.map((n) => ({ src: n, dst: `/clones/${n}` })), ...(journal ? [{ src: journal, dst: journal }] : [])],
      mount: (id, pid, person, b) => step(`mount ${id} ${pid} ${person} ${b.map((x) => x.dst).join(' ')}`, undefined),
      prepare: async (id, names) => {
        await step(`prepare ${id} ${names.join(',')}`, undefined);
        const record = { ...records.get(id)!, repos: Object.fromEntries(names.map((n) => [n, { branch: 'b', from: 'origin/main', base: 'abc' }])) };
        records.write(record);
        return { record, times: { addMs: 7, stale: 0, fetchFailed: 0, waitMs: 0, late: false, refreshAgeMs: 900 } };
      },
    },
    dial: o.dial ?? (async () => sock),
    settleMs: o.settleMs ?? 0,
    deferMs: o.deferMs,
  };
  return { ...sandboxSpares(d), log, proxy, ups, records, locks, runRoot, tm };
}

describe('a spare container', () => {
  it('is bound to one thread: the record under its id, then the mounts with the journal, then the worktrees', async () => {
    const t = rig({ api: true });
    const { id } = await t.launch();
    t.log.length = 0;
    const b = await t.bind(id, spec, {});
    expect(t.log).toEqual([
      `definition ${id} of pat`, // the folder's own: a spare had none
      'dirs C1:1.1 hello',
      `mint ${id} RUN/${id} sdk=-`, // a new thread: no transcript
      `pid ${id}`,
      `mount ${id} 7 pat /workspace /clones/hello /data/journals/s1`,
      `prepare ${id} hello`,
    ]);
    // Until its claim is answered the record says so: whatever is found under this id is not known to be the thread's runner.
    expect(t.records.find(spec)).toMatchObject({ id, person: 'pat', key: 'C1:1.1', repos: { hello: {} }, unclaimed: true });
    expect(b.record.unclaimed).toBe(true);
    expect(t.claimed(id)).not.toHaveProperty('unclaimed');
    expect(t.records.get(id)).not.toHaveProperty('unclaimed');
    expect(t.records.get(id)).toMatchObject({ id, key: 'C1:1.1', repos: { hello: {} } });
    expect(b).toMatchObject({ record: { id, key: 'C1:1.1' }, run: t.runRoot(id), api: { token: 'tok' }, addMs: 7 });
    expect(b.session).not.toHaveProperty('sdkSessionId');
    expect(t.ids()).toEqual([]);
    // Bound once: not to a second thread. And its thread is known from now on: it takes no second spare (start-runner.ts asks).
    await expect(t.bind(id, thread('C1:2.2', 'cs_0000000000000002'), {})).rejects.toThrow(/not a spare/);
    expect(t.known(spec)).toBe(true);
    expect(t.known(thread('C1:2.2', 'cs_0000000000000002'))).toBe(false);
    expect(t.known(thread('C9:legacy', 'cs_0000000000000003'))).toBe(true); // ONE-TIME systemd->podman migration (work 103): a fork with no record takes no spare
    expect(t.records.all().map((r) => r.id)).toEqual([id]);
  });

  it('that could not be removed was stopped with no grace before: nothing of a half-bound spare keeps running, and its record says it was never claimed', async () => {
    const t = rig({ fail: { prepare: new Error('no worktree') }, stays: true });
    const { id } = await t.launch();
    await expect(t.bind(id, spec, {})).rejects.toThrow('no worktree');
    t.log.length = 0;
    await t.discard(id);
    expect(t.log).toEqual([`stop ${id} 0`, `remove ${id}`]);
    expect(t.records.get(id)).toMatchObject({ key: 'C1:1.1', unclaimed: true });
  });

  it('whose connection closed is removed with its run directory; a bound one is its thread\'s and stays', async () => {
    const t = rig();
    const a = await t.launch();
    const b = await t.launch();
    await t.bind(b.id, spec, {});
    t.log.length = 0;
    await Promise.all([t.gone(a.id), t.gone(a.id), t.gone(b.id)]);
    // By container, with no grace: a spare is never waited for, whether or not it heard an `exit`.
    expect(t.log).toEqual([`stop ${a.id} 0`, `remove ${a.id}`, `deleteRun ${a.id}`]); // once
    expect(existsSync(t.runRoot(a.id))).toBe(false);
    expect(existsSync(t.runRoot(b.id))).toBe(true);
  });
});
