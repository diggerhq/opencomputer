import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ScriptError, type ScriptRunner } from '../../workspaces/script-runner.js';
import type { Mounts } from './mounts.js';
import type { Records, SandboxRecord } from './records.js';
import { parseSnapshot, sandboxSnapshots } from './snapshots.js';

const record: SandboxRecord = {
  id: 'r1', person: 'p', key: 'T1:C1:1.1', createdAt: '', usedAt: '',
  repos: { alpha: { branch: 'sp/k', from: 'main', base: 'b' }, beta: { branch: 'sp/k', from: 'main', base: 'b' } },
};
const records = { get: (id: string) => (id === 'r1' ? record : undefined) } as unknown as Records;
const mounts = { workspace: () => '/data/people/p/sessions/T1-C1-1-1', registry: (_r: unknown, n: string) => `/data/people/p/wt/T1-C1-1-1/${n}` } as unknown as Mounts;

function setup(answer: (call: number, script: string) => Promise<string>) {
  const calls: { script: string; args: string[]; binds?: unknown[]; in?: string }[] = [];
  const helper = (_person: string, binds: unknown[]): ScriptRunner => ({
    run: async (script: string, args: string[]) => (calls.push({ script, args, binds }), answer(calls.length, script)),
  }) as unknown as ScriptRunner;
  const scripts = (id: string): ScriptRunner => ({
    run: async (script: string, args: string[]) => (calls.push({ script, args, in: id }), answer(calls.length, script)),
  }) as unknown as ScriptRunner;
  const s = sandboxSnapshots({ records, mounts, helper, scripts, dir: mkdtempSync(path.join(tmpdir(), 'snapshots-')) });
  return { s, calls };
}

describe('thread snapshots (work 183)', () => {
  it('reads the script by position', () => {
    expect(parseSnapshot('1\tok\tabc\tdef\tsp/k\t2\n2\tok\tnone\t-\t-\t0\n', ['alpha', 'beta', 'gamma'])).toEqual({
      alpha: { ok: true, snapshot: 'abc', head: 'def', branch: 'sp/k', leftOut: 2 },
      beta: { ok: true, snapshot: 'none', head: '-', branch: null, leftOut: 0 },
      gamma: { ok: false, error: 'no result' },
    });
    expect(parseSnapshot('1\tfailed\tfatal: no\n', ['alpha'])).toEqual({ alpha: { ok: false, error: 'fatal: no' } });
  });

  it('runs in a helper with the workspace and registries read-only, and records the result', async () => {
    const { s, calls } = setup(async () => '1\tok\tabc\tdef\tsp/k\t0\n2\tfailed\tfatal: no\n');
    await s.turnEnded('r1');
    expect(calls[0]!.args).toEqual(['/workspace', 'T1-C1-1-1', 'alpha', 'beta']);
    expect(calls[0]!.binds).toEqual([
      { src: '/data/people/p/sessions/T1-C1-1-1', dst: '/workspace', ro: true },
      { src: '/data/people/p/wt/T1-C1-1-1/alpha', dst: '/clones/alpha/.git/worktrees', ro: true },
      { src: '/data/people/p/wt/T1-C1-1-1/beta', dst: '/clones/beta/.git/worktrees', ro: true },
    ]);
    expect(s.last('p', 'T1:C1:1.1')).toMatchObject({ key: 'T1:C1:1.1', repos: { alpha: { ok: true, snapshot: 'abc' }, beta: { ok: false, error: 'fatal: no' } } });
  });

  it('runs one at a time per thread, and once more for turns that ended meanwhile', async () => {
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    const { s, calls } = setup(async (n) => (n === 1 && (await first), '1\tok\tabc\tdef\tsp/k\t0\n2\tok\tabc\tdef\tsp/k\t0\n'));
    const done = s.turnEnded('r1');
    await s.turnEnded('r1');
    await s.turnEnded('r1');
    expect(calls.length).toBe(1);
    release();
    await done;
    expect(calls.length).toBe(2);
  });

  it('records a failed run as failed for every repository, and never rejects', async () => {
    const { s } = setup(async () => {
      throw new ScriptError('ws-snapshot.sh', 1, 'gone', false);
    });
    await expect(s.turnEnded('r1')).resolves.toBeUndefined();
    expect(s.last('p', 'T1:C1:1.1')?.repos).toEqual({ alpha: { ok: false, error: expect.any(String) }, beta: { ok: false, error: expect.any(String) } });
    await expect(s.turnEnded('missing')).resolves.toBeUndefined();
  });

  it('restores a thread from its last snapshot: fetched in a helper, laid back in its container', async () => {
    const { s, calls } = setup(async (_n, script) =>
      script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\n2\tok\tnone\t-\t-\t0\n'
      : script === 'ws-restore-fetch.sh' ? 'alpha\tok\n'
      : 'alpha\tok\tsp/k\tdef\n');
    await s.turnEnded('r1');
    const fresh = { ...record, id: 'r2' };
    expect(await s.restore('r2', fresh, ['alpha', 'beta', 'gamma'])).toEqual(new Map([['alpha', 'restored on sp/k at def']]));
    expect(calls.slice(1)).toEqual([
      { script: 'ws-restore-fetch.sh', args: ['/workspace', 'T1-C1-1-1', 'alpha=abc'], binds: [{ src: '/data/people/p/sessions/T1-C1-1-1', dst: '/workspace' }] },
      { script: 'ws-restore.sh', args: ['/workspace', 'T1-C1-1-1', 'alpha=abc:def:sp/k'], in: 'r2' },
    ]);
  });

  it('restores nothing for a thread with no snapshot, and says why a fetch failed', async () => {
    const { s, calls } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\n2\tok\tabc\tdef\t-\t0\n' : 'alpha\tfailed\tno thread mirror\nbeta\tok\n'));
    expect(await s.restore('r1', record, ['alpha'])).toEqual(new Map());
    expect(calls).toEqual([]);
    await s.turnEnded('r1');
    const out = await s.restore('r1', record, ['alpha', 'beta']);
    expect(out.get('alpha')).toBe('not restored: no thread mirror');
    expect(calls.at(-1)).toMatchObject({ script: 'ws-restore.sh', args: ['/workspace', 'T1-C1-1-1', 'beta=abc:def:-'] });
  });

  it('verifies a thread by reading its snapshot back, after taking one when the last is older than its last use', async () => {
    const { s, calls } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\n2\tok\tabd\tdef\tsp/k\t0\n' : 'alpha\tok\nbeta\tok\n'));
    expect(await s.verify(record, Date.now())).toBeUndefined();
    expect(calls.map((c) => c.script)).toEqual(['ws-snapshot.sh', 'ws-restore-fetch.sh']);
    expect(calls[1]).toMatchObject({ args: ['/tmp/verify', 'T1-C1-1-1', 'alpha=abc', 'beta=abd'], binds: [] });
    expect(await s.verify(record, 0)).toBeUndefined();
    expect(calls.length).toBe(3); // no new snapshot
  });

  it('does not verify a failed snapshot, a repository with none, or one the mirror does not give back', async () => {
    const { s } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tnone\t-\t-\t0\n2\tfailed\tfatal: no\n' : ''));
    expect(await s.verify(record, 0)).toBe("alpha has no GitHub origin to mirror, beta's snapshot failed: fatal: no");
    const t = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\n2\tok\tabd\tdef\tsp/k\t0\n' : 'alpha\tok\nbeta\tfailed\tthe mirror has nothing\n'));
    expect(await t.s.verify(record, 0)).toBe("beta's snapshot not read back: the mirror has nothing");
  });
});
