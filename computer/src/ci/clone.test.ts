import { mkdir, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Clone, pruneLogs } from './clone.js';
import type { CiConfig } from './config.js';
import { FakeGuest, fakeExec, golden, memLog, tmpConfig } from './test-fakes.js';

const JIT = 'c2VjcmV0LWppdC1jb25maWc=';

function clone(c: CiConfig, guest: FakeGuest, opts: { fail?: (line: string) => boolean; resize?: boolean; meta?: object } = {}) {
  const x = fakeExec((l) => (opts.fail?.(l) ? { code: 1, stderr: 'boom' } : undefined));
  const { log, events } = memLog();
  const lease = { jobId: 'job-1', size: (opts.resize ? '4x16' : '2x8') as '2x8' | '4x16', index: 2, units: opts.resize ? 2 : 1, burst: false };
  const cl = new Clone({ config: c, exec: x.exec, log, reach: async () => guest.conn() }, lease, golden(c.root, opts.meta), !!opts.resize);
  return { cl, lines: x.lines, events };
}

const exists = (p: string) => stat(p).then(() => true, () => false);

describe('Clone', () => {
  it('restores, preps, runs and tears down, in order', async () => {
    const c = await tmpConfig();
    const g = new FakeGuest({ run: [{ t: 'out', line: 'Running job: build' }, { t: 'exit', code: 0 }] });
    const { cl, lines, events } = clone(c, g);
    const v = await cl.run(JIT);
    expect(v).toMatchObject({ state: 'done', exitCode: 0, index: 2 });
    const helper = '/usr/bin/sudo -n /usr/local/libexec/oc-ci/oc-ci-vm';
    expect(lines).toEqual([
      `/usr/bin/qemu-img create -q -f qcow2 -F qcow2 -b ${c.root}/golden/g1/disk.qcow2 ${c.root}/clones/2/disk.qcow2`,
      `${helper} net-up 2`,
      `${helper} start 2 g1 8192 ondemand_no_background_fetch_pages`,
      `${helper} stop 2`,
      `${helper} net-down 2`,
    ]);
    expect(g.sent.map((m) => m.op)).toEqual(['prep', 'run']);
    expect(g.sent[0]).toMatchObject({ cpus: 2, hostname: expect.stringMatching(/^oc-ci-2-/), machineId: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(g.sent[1]).toEqual({ op: 'run', jitConfig: JIT });
    expect(await exists(path.join(c.root, 'clones', '2'))).toBe(false);
    const kept = await readFile(path.join(c.root, 'logs', 'job-1.log'), 'utf8');
    expect(kept).toContain('Running job: build');
    // The credential is in no log, no event, no view.
    expect(kept).not.toContain(JIT);
    expect(JSON.stringify(events)).not.toContain(JIT);
    expect(JSON.stringify(v)).not.toContain(JIT);
    expect(events.map((e) => e.event)).toEqual(['clone.prepping', 'clone.running', 'clone.tearing-down', 'clone.done']);
  });

  it('resizes a clone served by hotplug, after the restore', async () => {
    const c = await tmpConfig();
    const { cl, lines } = clone(c, new FakeGuest(), { resize: true });
    await cl.run(JIT);
    expect(lines[2]).toMatch(/start 2 g1 16384 ondemand_no_background_fetch_pages$/);
    expect(lines[3]).toBe(`/usr/local/libexec/oc-ci/ch-remote --api-socket ${c.root}/clones/2/api.sock resize --cpus 4 --memory 16384M`);
  });

  it('is failed with the runner exit code', async () => {
    const c = await tmpConfig();
    const { cl } = clone(c, new FakeGuest({ run: [{ t: 'exit', code: 3 }] }));
    expect(await cl.run(JIT)).toMatchObject({ state: 'failed', exitCode: 3 });
  });

  it('is failed when GitHub refuses the golden runner as deprecated, though it exits 0', async () => {
    const c = await tmpConfig();
    const line = 'An error occured: Runner version v2.328.0 is deprecated and cannot receive messages.';
    const { cl } = clone(c, new FakeGuest({ run: [{ t: 'out', line }, { t: 'exit', code: 0 }] }));
    expect(await cl.run(JIT)).toMatchObject({ state: 'failed', exitCode: 0, error: expect.stringMatching(/2\.328\.0 is deprecated/) });
  });

  it('tears down everything when a step fails, and keeps going when teardown steps fail', async () => {
    const c = await tmpConfig();
    const { cl, lines, events } = clone(c, new FakeGuest(), { fail: (l) => / start | stop /.test(l) });
    const v = await cl.run(JIT);
    expect(v.state).toBe('failed');
    expect(v.error).toMatch(/start 2: exit 1: boom|exit 1: boom/);
    expect(lines.slice(-2)).toEqual([expect.stringMatching(/ stop 2$/), expect.stringMatching(/ net-down 2$/)]);
    expect(events.some((e) => e.event === 'clone.teardown' && String(e.fields?.problem).startsWith('stop'))).toBe(true);
    expect(await exists(path.join(c.root, 'clones', '2'))).toBe(false);
    expect(await readFile(path.join(c.root, 'logs', 'job-1.log'), 'utf8')).toContain('oc-ci: failed:');
  });

  it('fails when the guest refuses prep or goes away mid-job', async () => {
    const c = await tmpConfig();
    const a = clone(c, new FakeGuest({ prep: { t: 'error', error: 'clock_settime: EPERM' } }));
    expect(await a.cl.run(JIT)).toMatchObject({ state: 'failed', error: expect.stringMatching(/EPERM/) });
    const b = clone(c, new FakeGuest({ run: [{ t: 'out', line: 'x' }, 'close'] }));
    expect(await b.cl.run(JIT)).toMatchObject({ state: 'failed', error: expect.stringMatching(/closed the connection/) });
  });

  it('stops a running job on cancel', async () => {
    const c = await tmpConfig();
    const g = new FakeGuest({ run: ['hang'] });
    const { cl, lines } = clone(c, g);
    const p = cl.run(JIT);
    await new Promise((r) => setTimeout(r, 20));
    expect(cl.view.state).toBe('running');
    cl.cancel('draining');
    const v = await p;
    expect(v).toMatchObject({ state: 'failed', error: 'cancelled: draining' });
    expect(lines.at(-2)).toMatch(/ stop 2$/);
  });

  it('times out a job that runs too long', async () => {
    const c = { ...(await tmpConfig()), jobTimeoutMs: 30 };
    const { cl } = clone(c, new FakeGuest({ run: ['hang'] }));
    expect(await cl.run(JIT)).toMatchObject({ state: 'failed', error: expect.stringMatching(/said nothing|ran past/) });
  });
});

describe('pruneLogs', () => {
  it('keeps the newest', async () => {
    const c = await tmpConfig();
    const dir = path.join(c.root, 'logs');
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 5; i++) {
      const f = path.join(dir, `j${i}.log`);
      await writeFile(f, String(i));
      await utimes(f, 1000 + i, 1000 + i);
    }
    await writeFile(path.join(dir, 'notes.txt'), 'kept');
    expect((await pruneLogs(dir, 2)).sort()).toEqual(['j0.log', 'j1.log', 'j2.log']);
    expect((await readdir(dir)).sort()).toEqual(['j3.log', 'j4.log', 'notes.txt']);
  });
});
