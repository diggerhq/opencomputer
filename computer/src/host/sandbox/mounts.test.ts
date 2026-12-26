import { describe, expect, it } from 'vitest';
import { mounts } from './mounts.js';
import type { AsRunner, RunOptions } from './podman.js';

const r = { person: 'pat', key: 'C1:1.1' };

function rig() {
  const calls: { args: string[]; o: RunOptions }[] = [];
  const as: AsRunner = { settled: async () => {}, run: async () => '', podman: async (args, o) => (calls.push({ args, o }), '') };
  return { m: mounts({ as, root: '/opt/slack-presence/releases/r1', dataDir: '/data' }), calls };
}

describe('mounts (work 103, "Mount helper")', () => {
  it('order: the workspace, every clone, every registry inside its clone, the journal last at its own path', () => {
    const { m } = rig();
    expect(m.bindsFor(r, ['alpha', 'beta'], '/data/journals/cs_1')).toEqual([
      { src: '/data/people/pat/sessions/C1-1-1', dst: '/workspace' },
      { src: '/data/people/pat/ws/alpha', dst: '/clones/alpha' },
      { src: '/data/people/pat/ws/beta', dst: '/clones/beta' },
      { src: '/data/people/pat/wt/C1-1-1/alpha', dst: '/clones/alpha/.git/worktrees' },
      { src: '/data/people/pat/wt/C1-1-1/beta', dst: '/clones/beta/.git/worktrees' },
      { src: '/data/journals/cs_1', dst: '/data/journals/cs_1' },
    ]);
    expect(m.bindsFor(r, [])).toEqual([{ src: '/data/people/pat/sessions/C1-1-1', dst: '/workspace' }]);
    expect(m.repoBinds(r, ['alpha']).map((b) => b.dst)).toEqual(['/clones/alpha', '/clones/alpha/.git/worktrees']);
  });

  it('a name that is not one path component names nothing', () => {
    const { m } = rig();
    for (const bad of ['..', '.', '', 'a/b', '.git', '-x', 'a b']) {
      expect(() => m.clone('pat', bad)).toThrow('bad repository name');
      expect(() => m.registry(r, bad)).toThrow('bad repository name');
    }
    expect(() => m.workspace({ person: '../quinn', key: 'k' })).toThrow('bad person name');
    expect(() => m.clones('')).toThrow('bad person name');
  });
});
