import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Clone } from './clone.js';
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
});
