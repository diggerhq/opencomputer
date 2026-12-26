// The standby workspace's contract (standby.ts): one per person, taken once and
// only when it holds the thread's repositories, removed when unused or stale.
// Its own file because the take is what keeps two threads from one workspace.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ScriptRunner } from '../../workspaces/script-runner.js';
import type { AsRunner } from './podman.js';

// SP_DATA and SP_DEFINITION are read when their modules load.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-stb-'));
process.env.SP_DATA = data;
const definition = path.join(data, 'def', 'acme.json');
process.env.SP_DEFINITION = definition;
const { mounts } = await import('./mounts.js');
const { sandboxStandby } = await import('./standby.js');

mkdirSync(path.dirname(definition), { recursive: true });
const define = (names: string[]) => writeFileSync(definition, JSON.stringify({ name: 'acme', repos: names.map((n) => ({ name: n, remote: `https://github.com/acme/${n}` })) }));
const person = path.join(data, 'people', 'pat');

/** Runs what the host runs, here as this user; the helper is ws-standby.sh's lines, its worktrees a directory each. */
function rig(o: { fail?: string } = {}) {
  let clock = 1_000_000;
  const helps: string[][] = [];
  const as: AsRunner = { settled: async () => {}, run: async (argv) => (await promisify(execFile)(argv[0], argv.slice(1))).stdout, podman: async () => '' };
  const m = mounts({ as, root: '/opt/r1', dataDir: data });
  const helper = (_p: string, binds: { src: string; dst: string }[]): ScriptRunner => ({
    clones: '/clones', workspace: () => '/workspace',
    async run(_s, args) {
      helps.push(args.slice(2));
      const ws = binds[0].src;
      return args.slice(2).map((n) => {
        if (n === o.fail) return `${n}\tfailed\tfatal: no\n`;
        const how = existsSync(path.join(ws, n)) ? 'moved' : 'made';
        mkdirSync(path.join(ws, n), { recursive: true });
        return `${n}\tok\tmain\thead-${n}\t${how}\n`;
      }).join('');
    },
  });
  const s = sandboxStandby({ as, mounts: m, helper, now: () => clock, idleMs: 1000 });
  return { s, m, helps, tick: (ms: number) => (clock += ms) };
}
const thread = (key: string) => ({ person: 'pat', key });

beforeEach(() => {
  rmSync(person, { recursive: true, force: true });
  for (const n of ['alpha', 'beta']) mkdirSync(path.join(person, 'ws', n, '.git'), { recursive: true });
  define(['alpha', 'beta']);
});

describe('a person\'s standby workspace', () => {
  it('is made once, left as it is while origin stays, moved forward when it moves', async () => {
    const t = rig();
    expect((await t.s.make('pat')).result).toBe('made');
    expect((await t.s.make('pat', new Map([['alpha', 'head-alpha']]))).result).toBe('current');
    expect(t.helps.length).toBe(1); // no helper while nothing moved
    expect((await t.s.make('pat', new Map([['alpha', 'newer']]))).result).toBe('moved');
    expect(t.helps.length).toBe(2);
    expect(readdirSync(t.m.standby('pat').workspace).sort()).toEqual(['alpha', 'beta']);
  });

  it('take: renamed into the thread\'s workspace and registries; two starts at once, one takes it, the other finds none', async () => {
    const t = rig();
    await t.s.make('pat');
    const [a, b] = await Promise.all([t.s.take(thread('C1:1.1'), ['alpha', 'beta']), t.s.take(thread('C2:1.1'), ['beta', 'alpha'])]);
    expect([a, b]).toEqual(['taken', 'none']);
    expect(readdirSync(t.m.workspace(thread('C1:1.1'))).sort()).toEqual(['alpha', 'beta']);
    expect(readdirSync(path.dirname(t.m.registry(thread('C1:1.1'), 'alpha'))).sort()).toEqual(['alpha', 'beta']);
    expect(existsSync(t.m.workspace(thread('C2:1.1')))).toBe(false);
    expect(existsSync(t.m.standby('pat').root)).toBe(false);
    expect(t.s.has('pat')).toBe(false);
  });

  it('take: none into a thread that has files, stale (and removed) for other repositories, none after a failed make', async () => {
    const t = rig();
    await t.s.make('pat');
    mkdirSync(t.m.workspace(thread('C1:1.1')), { recursive: true });
    expect(await t.s.take(thread('C1:1.1'), ['alpha', 'beta'])).toBe('none');
    expect(t.s.has('pat')).toBe(true);
    expect(await t.s.take(thread('C2:1.1'), ['alpha'])).toBe('stale');
    expect(existsSync(t.m.standby('pat').root)).toBe(false);
    const f = rig({ fail: 'beta' });
    expect((await f.s.make('pat')).result).toBe('failed');
    expect(existsSync(f.m.standby('pat').root)).toBe(false);
    expect(await f.s.take(thread('C3:1.1'), ['alpha', 'beta'])).toBe('none');
  });

  it('sweep: kept while refreshes ask for it, removed once unused, once the repositories differ, or when this process did not make it', async () => {
    const t = rig();
    await t.s.make('pat');
    t.tick(500);
    expect(await t.s.sweep('pat')).toBe(false);
    await t.s.make('pat');
    t.tick(900);
    expect(await t.s.sweep('pat')).toBe(false); // asked for 900 ms ago
    t.tick(200);
    expect(await t.s.sweep('pat')).toBe(true);
    expect(existsSync(t.m.standby('pat').root)).toBe(false);
    await t.s.make('pat');
    define(['alpha']);
    expect(await t.s.sweep('pat')).toBe(true);
    define(['alpha', 'beta']);
    mkdirSync(t.m.standby('pat').workspace, { recursive: true }); // left by a host before a restart
    expect(await rig().s.sweep('pat')).toBe(true);
    expect(existsSync(t.m.standby('pat').root)).toBe(false);
  });
});
