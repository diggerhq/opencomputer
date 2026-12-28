import type net from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerSpec, SessionSpec } from '../../protocol.js';
import type { RunnerApi } from '../../protocol-api.js';
import { createTelemetry } from '../../telemetry/emitter.js';
import type { TelemetryEvent } from '../../telemetry/envelope.js';
import type { ContainerInfo } from './containers.js';
import { storageNames } from '../../workspaces/clones.js';
import { sandboxRecords } from './records.js';
import { PodmanError } from './podman.js';
import { launchCode, type SandboxStartDeps, sandboxStarts } from './start.js';
import { threadLocks } from './thread-lock.js';

const IMAGE = 'ghcr.io/diggerhq/computer-session:64a672bb773b059c82f67c9f52741a0540ca1d1c';
const owner = { id: 'usr_pat', dir: 'pat', gitName: 'Pat', gitEmail: 'pat@example.com' };
const thread = (key: string, sessionId: string): SessionSpec => ({
  sessionId, storage: storageNames({ key }), owner, title: 't', mode: 'default',
  origin: { type: 'slack', slack: { teamId: 'T1', channelId: 'C1', channelName: null, threadTs: '1.1', url: null } },
  delivery: { generation: 1, mode: 'slack', team: 'T1', channel: 'C1', threadTs: '1.1', buttonAddress: key },
});
const spec = thread('C1:1.1', 'cs_0000000000000001');
const sock = { destroyed: false } as net.Socket;

function rig(o: { have?: ContainerInfo[]; homes?: string[]; fail?: Partial<Record<'create' | 'up' | 'inventory' | 'mount' | 'prepare', Error>>; stale?: boolean;
  dial?: () => Promise<net.Socket | undefined>; definition?: boolean; clones?: string[]; api?: boolean; unread?: string; there?: boolean; stays?: boolean; history?: string;
  legacy?: (records: ReturnType<typeof sandboxRecords>) => SandboxStartDeps['legacy'] } = {}) { // legacy: ONE-TIME systemd->podman migration (work 103)
  const log: string[] = [];
  const ups: RunnerSpec[] = [];
  const sent: TelemetryEvent[] = [];
  const tm = createTelemetry({ service: 'host', version: 'v', region: 'r', send: (b) => void sent.push(...b.events) });
  const dir = mkdtempSync(path.join(tmpdir(), 'records-'));
  if (o.unread) writeFileSync(path.join(dir, `${o.unread}.json`), '{"id":');
  const records = sandboxRecords(dir);
  const locks = threadLocks();
  const step = async <T>(name: string, v: T): Promise<T> => {
    log.push(name);
    const e = o.fail?.[name.split(' ')[0] as 'create'];
    if (e) throw e;
    return v;
  };
  const d: SandboxStartDeps = {
    tm, records, locks, image: IMAGE, abi: '2', version: 'v9',
    runRoot: (id) => `/run/sp/sandbox/${id}`,
    containers: {
      create: (id) => step(`create ${id}`, 11),
      recreate: (id) => step(`recreate ${id}`, 22),
      up: async (id, rs, record, mount) => {
        ups.push(rs);
        const up = await step(`up ${id} ${record?.key}`, { pid: 5, startMs: 33, tokens: { close: () => void log.push('tokens closed') } });
        await mount?.(5);
        return { ...up, mountMs: 4 };
      },
      stop: (id) => step(`stop ${id}`, undefined),
      remove: (id) => step(`remove ${id}`, !o.stays),
      inventory: () => step('inventory', { containers: o.have ?? [], volumes: (o.homes ?? []).map((id) => ({ id, createdAt: 0 })), foreign: [] }),
      stale: async () => !!o.stale,
      unitActive: async () => true,
      diagnose: async () => 'Active: inactive (dead)\n--- podman logs\nboom',
    },
    mint: async (s, id, run) => (log.push(`mint ${id} ${run} sdk=${s.sdkSessionId ?? '-'}`), o.api ? ({ journal: '/data/journals/s1/journal.jsonl' } as RunnerApi) : undefined),
    pullHistory: o.history === undefined ? undefined : async (r) => (log.push(`history ${r.id}`), o.history),
    workspaces: () => !!o.definition,
    workspace: {
      repos: (r) => (r.repos ? Object.keys(r.repos) : (o.clones ?? [])),
      there: () => !!o.there,
      dirs: async (r, names) => void log.push(`dirs ${r.key} ${names.join(',')}`),
      binds: (r, names, journal) => [{ src: `ws:${r.key}`, dst: '/workspace' }, ...names.map((n) => ({ src: n, dst: `/clones/${n}` })), ...(journal ? [{ src: journal, dst: journal }] : [])],
      mount: (id, pid, person, b) => step(`mount ${id} ${pid} ${person} ${b.map((x) => x.dst).join(' ')}`, undefined),
      prepare: async (id, names) => {
        await step(`prepare ${id} ${names.join(',')}`, undefined);
        const record = { ...records.get(id)!, repos: Object.fromEntries(names.map((n) => [n, { branch: 'sp/C1-1-1', from: 'origin/main', base: 'abc' }])) };
        records.write(record);
        return { record, times: { addMs: 7, stale: 0, fetchFailed: 0, waitMs: 0, late: false, refreshAgeMs: 900 } };
      },
    },
    dial: o.dial ?? (async () => sock),
    legacy: o.legacy?.(records), // ONE-TIME systemd->podman migration (work 103): delete in step 11
  };
  const events = async () => (await tm.flush(), sent);
  return { ...sandboxStarts(d), log, ups, records, locks, events, tm };
}
const container = (id: string, over: Partial<ContainerInfo> = {}): ContainerInfo => ({ id, state: 'exited', abi: '2', image: IMAGE, createdAt: 0, ...over });

afterEach(() => vi.useRealTimers());

describe('sandbox start', () => {
  it('a new home gets the thread\'s saved transcripts before the runner starts, and resumes only when they came back', async () => {
    const t = rig({ history: 'restored (99 bytes)' });
    const s = await t.start({ ...spec, sdkSessionId: 'sdk-old' }, {});
    const id = s.record.id;
    expect(t.log).toEqual(['dirs C1:1.1 ', `create ${id}`, `history ${id}`, `mint ${id} /run/sp/sandbox/${id} sdk=sdk-old`, `up ${id} C1:1.1`, `mount ${id} 5 pat /workspace`]);
    expect(t.ups[0].session).toMatchObject({ sdkSessionId: 'sdk-old' });
    for (const history of ['none', 'not restored: download: HTTP 403']) {
      const u = rig({ history });
      const r = await u.start({ ...spec, sdkSessionId: 'sdk-old' }, {});
      expect(u.log).toContain(`history ${r.record.id}`);
      expect(u.ups[0].session).not.toHaveProperty('sdkSessionId');
    }
  });

  it('a start waits for the thread\'s turn, and only then looks for its record: a thread pruned meanwhile starts as a new one and is prepared', async () => {
    const t = rig({ definition: true, clones: ['alpha'] });
    const old = { id: 'aaaaaaaaaaaaaaaa', person: 'pat', key: 'C1:1.1', createdAt: '', usedAt: '', repos: { alpha: { branch: 'sp/C1-1-1', from: 'origin/main', base: 'abc' } } };
    t.records.write(old);
    let pruned!: () => void;
    // What prune.ts does with the turn: everything of the thread goes, its record last.
    void t.locks.run('pat', 'C1:1.1', () => new Promise<void>((r) => (pruned = () => (t.records.delete(old.id), r()))));
    const starting = t.start(spec, {});
    await new Promise((r) => setTimeout(r, 20));
    expect(t.log).toEqual([]);
    expect(t.records.get(old.id)).toEqual(old); // not written by a start that has not begun
    pruned();
    const s = await starting;
    expect(s.record.id).not.toBe(old.id);
    expect(s.resumed).toBe(false);
    expect(t.log).toContain(`create ${s.record.id}`);
    expect(t.log).toContain(`prepare ${s.record.id} alpha`);
  });

  const resume = async (o: Parameters<typeof rig>[0], id = 'aaaaaaaaaaaaaaaa', sent: Partial<SessionSpec> = {}) => {
    const t = rig(o);
    t.records.write({ id, person: 'pat', key: 'C1:1.1', createdAt: 'then', usedAt: 'then' });
    const s = await t.start({ ...spec, ...sent }, {});
    return { t, s, id };
  };

  it('a thread with files but no record, while a record file did not load, is not started: nothing is made over what may be its', async () => {
    const t = rig({ unread: 'abababababababab', there: true });
    await expect(t.start(spec, {})).rejects.toThrow("this thread has files but no sandbox record, and the record abababababababab.json did not load; nothing was started. Repair that file in the host's state/sandboxes, or remove it for a new sandbox");
    expect(t.log).toEqual([]);
    expect(t.records.all()).toEqual([]);
    // A thread with no files is new whatever did not load, and so is every thread once all records load.
    expect((await rig({ unread: 'abababababababab' }).start(spec, {})).resumed).toBe(false);
    expect((await rig({ there: true }).start(spec, {})).resumed).toBe(false);
  });

  it('a record whose spare was never claimed: its container and home are removed and made again, never used, whatever state they are in', async () => {
    const id = 'aaaaaaaaaaaaaaaa';
    const record = { id, person: 'pat', key: 'C1:1.1', createdAt: 'then', usedAt: 'then', repos: {}, unclaimed: true as const };
    // The Remove after the failed claim did not go through: the container is there, of this ABI, not stale, its home too.
    const t = rig({ have: [container(id, { state: 'running' })], homes: [id] });
    t.records.write(record);
    const s = await t.start({ ...spec, sdkSessionId: 'sdk1' }, {});
    expect(t.log).toEqual(['dirs C1:1.1 ', `remove ${id}`, `create ${id}`, `mint ${id} /run/sp/sandbox/${id} sdk=-`, `up ${id} C1:1.1`, `mount ${id} 5 pat /workspace`]);
    expect(s.session.sdkSessionId).toBeUndefined(); // a new home has no transcript
    expect(s.record).not.toHaveProperty('unclaimed');
    expect(t.records.get(id)).not.toHaveProperty('unclaimed');
    expect((await t.events()).find((e) => e.event_name === 'runner.launched')).toMatchObject({ data: { 'container.recreated': true, 'container.create_ms': 11 } });
    expect(t.tm.dropped).toEqual({});

    const stuck = rig({ have: [container(id)], homes: [id], stays: true });
    stuck.records.write(record);
    await expect(stuck.start(spec, {})).rejects.toThrow(`the spare this thread took was not claimed and could not be removed (sp-runner-${id}); nothing was started`);
    expect(stuck.log.filter((l) => /^(create|up|recreate)/.test(l))).toEqual([]);
    expect(stuck.records.get(id)).toMatchObject({ unclaimed: true });
  });

  it('a resume keeps the transcript only when the home was there before this start', async () => {
    const id = 'aaaaaaaaaaaaaaaa';
    // A record alone: the first start's Create failed (and took the home with it), or the volume was removed.
    for (const o of [{ have: [] }, { have: [container(id)] }]) {
      const { t, s } = await resume(o, id, { sdkSessionId: 'sdk1' });
      expect(t.log).toContain(`mint ${id} /run/sp/sandbox/${id} sdk=-`);
      expect(t.ups[0].session).not.toHaveProperty('sdkSessionId');
      expect(s.session.sdkSessionId).toBeUndefined();
      expect(t.ups[0].session?.forkPath).toBe('/workspace');
    }
    // The home is there and the container is not (an ABI change, a removed container): the transcript is in the home.
    const kept = await resume({ have: [], homes: [id] }, id, { sdkSessionId: 'sdk1' });
    expect(kept.t.ups[0].session).toMatchObject({ sdkSessionId: 'sdk1' });
    // The gateway sent none: none goes in.
    const none = await resume({ have: [container(id)], homes: [id] }, id);
    expect(none.t.ups[0].session).not.toHaveProperty('sdkSessionId');
  });

  it('a resume recreates the container when there is none, when its ABI differs, and when it is stale', async () => {
    for (const have of [[], [container('aaaaaaaaaaaaaaaa', { abi: '1' })], [container('aaaaaaaaaaaaaaaa', { state: 'running' })]]) {
      const { t, id } = await resume({ have, stale: have[0]?.state === 'running' });
      expect(t.log.filter((l) => !/^(mint|dirs|mount)/.test(l))).toEqual(['inventory', `recreate ${id}`, `up ${id} C1:1.1`]);
      expect((await t.events()).find((e) => e.event_name === 'runner.launched')?.data).toMatchObject({ 'container.recreated': true, 'container.create_ms': 22 });
    }
  });

  it('a failed launch says the step it stopped in and how, as a closed code', async () => {
    const t = rig({ fail: { up: new PodmanError('podman start: timed out', undefined, '', true) } });
    await expect(t.start(spec, {})).rejects.toThrow();
    expect((await t.events()).find((e) => e.event_name === 'runner.launched')).toMatchObject({ outcome: 'failed', error_type: 'launch', error_code: 'timed_out', data: { step: 'up' } });
    const u = rig({ have: [container('aaaaaaaaaaaaaaaa')], fail: { inventory: Object.assign(new Error('nope'), { code: 'EACCES' }) } });
    u.records.write({ id: 'aaaaaaaaaaaaaaaa', person: 'pat', key: 'C1:1.1', createdAt: 'then', usedAt: 'then' });
    await expect(u.start(spec, {})).rejects.toThrow();
    expect((await u.events()).find((e) => e.event_name === 'runner.launched')).toMatchObject({ error_code: 'eacces', data: { step: 'inventory' } });
    expect(launchCode(new PodmanError('x', 125, '', false))).toBe('exit_125');
    expect(launchCode(new Error('x'))).toBe('error');
  });

  it('a record without repos is prepared at its next start: the one before failed', async () => {
    const t = rig({ definition: true, clones: ['alpha'], have: [container('aaaaaaaaaaaaaaaa')] });
    t.records.write({ id: 'aaaaaaaaaaaaaaaa', person: 'pat', key: 'C1:1.1', createdAt: 'then', usedAt: 'then' });
    const s = await t.start(spec, {});
    expect(t.log.at(-1)).toBe('prepare aaaaaaaaaaaaaaaa alpha');
    expect(s.record.repos).toHaveProperty('alpha');
  });
});
