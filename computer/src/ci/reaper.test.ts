import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reap } from './reaper.js';
import { fakeExec, tmpConfig } from './test-fakes.js';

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
});
