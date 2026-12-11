import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { plan, reap, reapAll } from './reaper.js';
import { fakeExec, tmpConfig } from './test-fakes.js';

describe('reaper plan', () => {
  it('picks what no live clone owns', () => {
    expect(plan({ units: [0, 1, 3], netns: [1, 2, 3], dirs: ['0', '2', 'junk'] }, new Set([1, 3]))).toEqual({
      stop: [0],
      netDown: [2],
      rmDirs: ['0', '2', 'junk'],
    });
    expect(plan({ units: [1], netns: [1], dirs: ['1'] }, new Set([1]))).toEqual({ stop: [], netDown: [], rmDirs: [] });
  });

  it("leaves the golden build's namespace (index 63) alone", () => {
    expect(plan({ units: [], netns: [2, 63], dirs: [] }, new Set())).toEqual({ stop: [], netDown: [2], rmDirs: [] });
  });
});

describe('reap', () => {
  async function setup() {
    const c = await tmpConfig();
    for (const d of ['0', '1', '5']) await mkdir(path.join(c.root, 'clones', d), { recursive: true });
    const x = fakeExec((l) => {
      if (l.startsWith('systemctl list-units')) return { stdout: 'oc-ci-vm-0.service loaded active running a\noc-ci-vm-1.service loaded active running b\n' };
      if (l === 'ip netns list') return { stdout: 'oc-ci-1 (id: 1)\noc-ci-5 (id: 0)\n' };
      if (l.startsWith('pkill')) return { code: 1 };
      return undefined;
    });
    return { c, x };
  }

  it('leaves live clones alone', async () => {
    const { c, x } = await setup();
    const r = await reap(c, x.exec, () => new Set([1]));
    expect(r.errors).toEqual([]);
    expect(x.lines.filter((l) => l.includes('oc-ci-vm '))).toEqual([
      '/usr/bin/sudo -n /usr/local/libexec/oc-ci/oc-ci-vm stop 0',
      '/usr/bin/sudo -n /usr/local/libexec/oc-ci/oc-ci-vm net-down 5',
    ]);
    expect((await readdir(path.join(c.root, 'clones'))).sort()).toEqual(['1']);
  });

  it('removes everything at start', async () => {
    const { c, x } = await setup();
    const r = await reapAll(c, x.exec);
    expect(r.errors).toEqual([]);
    expect(x.lines[0]).toBe('/usr/bin/sudo -n /usr/local/libexec/oc-ci/oc-ci-vm reap');
    expect(x.lines).toContain('pkill -KILL -u oc-ci -x cloud-hypervisor');
    expect(await readdir(path.join(c.root, 'clones'))).toEqual([]);
  });

  it('reports a failing step and goes on', async () => {
    const c = await tmpConfig();
    const x = fakeExec((l) => (l.endsWith(' reap') ? { code: 1, stderr: 'sudo: a password is required' } : l.startsWith('pkill') ? { code: 1 } : undefined));
    const r = await reapAll(c, x.exec);
    expect(r.errors).toEqual([expect.stringMatching(/helper reap: .*password/)]);
  });
});
