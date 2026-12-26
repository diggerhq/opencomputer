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

/** The bucket's turns.json, as the presigned URLs reach it: one object, whatever the URL. */
type Bucket = { turns?: string; fail?: 'get' | 'put'; puts: string[]; fetch: typeof fetch };
function fakeBucket(turns?: object): Bucket {
  const b: Bucket = { puts: [], ...(turns && { turns: JSON.stringify(turns) }), fetch: (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      if (b.fail === 'put') return new Response('', { status: 500 });
      b.puts.push(String(init.body)); b.turns = String(init.body);
      return new Response('', { status: 200 });
    }
    if (b.fail === 'get') return new Response('', { status: 503 });
    return b.turns === undefined ? new Response('', { status: 404 }) : new Response(b.turns, { status: 200 });
  }) as typeof fetch };
  return b;
}

function setup(answer: (call: number, script: string) => Promise<string>, history?: (person: string, thread: string, object?: string) => Promise<{ putUrl?: string; getUrl?: string }>, toolchain?: (person: string, key: string) => { packages: string[]; lock?: string } | undefined, bucket: Bucket = fakeBucket()) {
  const calls: { script: string; args: string[]; binds?: unknown[]; in?: string; stdin?: unknown }[] = [];
  const helper = (_person: string, binds: unknown[]): ScriptRunner => ({
    run: async (script: string, args: string[], o: { stdin?: unknown }) => (calls.push({ script, args, binds, ...(o.stdin !== undefined && { stdin: o.stdin }) }), answer(calls.length, script)),
  }) as unknown as ScriptRunner;
  const scripts = (id: string): ScriptRunner => ({
    run: async (script: string, args: string[]) => (calls.push({ script, args, in: id }), answer(calls.length, script)),
  }) as unknown as ScriptRunner;
  const s = sandboxSnapshots({ records, mounts, helper, scripts, home: (id) => `sp-home-${id}`, history, toolchain, fetch: bucket.fetch, dir: mkdtempSync(path.join(tmpdir(), 'snapshots-')) });
  return { s, calls, bucket };
}

describe('thread snapshots (work 183)', () => {
  it('reads the script by position', () => {
    expect(parseSnapshot('1\tok\tabc\tdef\tsp/k\t2\tbbb\n2\tok\tnone\t-\t-\t0\t-\n', ['alpha', 'beta', 'gamma'])).toEqual({
      alpha: { ok: true, snapshot: 'abc', head: 'def', branch: 'sp/k', leftOut: 2, base: 'bbb' },
      beta: { ok: true, snapshot: 'none', head: '-', branch: null, leftOut: 0, base: null },
      gamma: { ok: false, error: 'no result' },
    });
    expect(parseSnapshot('1\tfailed\tfatal: no\n', ['alpha'])).toEqual({ alpha: { ok: false, error: 'fatal: no' } });
  });

  it('runs in a helper with the workspace and registries read-only, and records the result', async () => {
    const { s, calls } = setup(async () => '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tfailed\tfatal: no\n');
    await s.turnEnded('r1');
    // no bucket to number turns in: no turn ref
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
    const { s, calls } = setup(async (n) => (n === 1 && (await first), '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tabc\tdef\tsp/k\t0\tbbb\n'));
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
      script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tnone\t-\t-\t0\t-\n'
      : script === 'ws-restore-fetch.sh' ? 'alpha\tok\n'
      : 'alpha\tok\tsp/k\tdef\n');
    await s.turnEnded('r1');
    const fresh = { ...record, id: 'r2' };
    expect(await s.restore('r2', fresh, ['alpha', 'beta', 'gamma'])).toEqual(new Map([['alpha', 'restored on sp/k at def']]));
    expect(calls.slice(1)).toEqual([
      { script: 'ws-restore-fetch.sh', args: ['/workspace', 'T1-C1-1-1', 'alpha=abc'], binds: [{ src: '/data/people/p/sessions/T1-C1-1-1', dst: '/workspace' }] },
      { script: 'ws-restore.sh', args: ['/workspace', 'T1-C1-1-1', 'alpha=abc:bbb:sp/k'], in: 'r2' },
    ]);
  });

  it('fetches nothing for a repository GitHub has as it was, and restores none GitHub has no commit for', async () => {
    const { s, calls } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tbbb\tbbb\tsp/k\t0\tbbb\n2\tok\tabc\tdef\tsp/k\t0\t-\n' : 'alpha\tok\tsp/k\tbbb\n'));
    await s.turnEnded('r1');
    const out = await s.restore('r2', { ...record, id: 'r2' }, ['alpha', 'beta']);
    expect(out).toEqual(new Map([['beta', 'not restored: GitHub has no commit to lay its changes on'], ['alpha', 'restored on sp/k at bbb']]));
    expect(calls.slice(1).map((c) => [c.script, c.args])).toEqual([['ws-restore.sh', ['/workspace', 'T1-C1-1-1', 'alpha=bbb:bbb:sp/k']]]);
    expect(await s.verify(record, 0)).toBe('beta has no commit on GitHub to lay its changes on');
    expect(calls.length).toBe(2); // nothing to read back
  });

  it('restores nothing for a thread with no snapshot, and says why a fetch failed', async () => {
    const { s, calls } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tabc\tdef\t-\t0\tbbb\n' : 'alpha\tfailed\tno thread mirror\nbeta\tok\n'));
    expect(await s.restore('r1', record, ['alpha'])).toEqual(new Map());
    expect(calls).toEqual([]);
    await s.turnEnded('r1');
    const out = await s.restore('r1', record, ['alpha', 'beta']);
    expect(out.get('alpha')).toBe('not restored: no thread mirror');
    expect(calls.at(-1)).toMatchObject({ script: 'ws-restore.sh', args: ['/workspace', 'T1-C1-1-1', 'beta=abc:bbb:-'] });
  });

  it('verifies a thread by reading its snapshot back, after taking one when the last is older than its last use', async () => {
    const { s, calls } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tabd\tdef\tsp/k\t0\tbbb\n' : 'alpha\tok\nbeta\tok\n'));
    expect(await s.verify(record, Date.now())).toBeUndefined();
    expect(calls.map((c) => c.script)).toEqual(['ws-snapshot.sh', 'ws-restore-fetch.sh']);
    expect(calls[1]).toMatchObject({ args: ['/tmp/verify', 'T1-C1-1-1', 'alpha=abc', 'beta=abd'], binds: [] });
    expect(await s.verify(record, 0)).toBeUndefined();
    expect(calls.length).toBe(3); // no new snapshot
  });

  it('does not verify a failed snapshot, a repository with none, or one the mirror does not give back', async () => {
    const { s } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tnone\t-\t-\t0\t-\n2\tfailed\tfatal: no\n' : ''));
    expect(await s.verify(record, 0)).toBe("alpha has no GitHub origin to mirror, beta's snapshot failed: fatal: no");
    const t = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tabd\tdef\tsp/k\t0\tbbb\n' : 'alpha\tok\nbeta\tfailed\tthe mirror has nothing\n'));
    expect(await t.s.verify(record, 0)).toBe("beta's snapshot not read back: the mirror has nothing");
  });

  it('saves the history after the worktrees, from the home read-only, with the URL on stdin; a failure is recorded', async () => {
    const asked: string[] = [];
    const urls = async (p: string, t: string, o?: string) => (asked.push(`${p}/${t}${o ? `/${o}` : ''}`), { putUrl: `https://t3/put${o ? `/${o}` : ''}`, getUrl: 'https://t3/get' });
    const { s, calls } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tabd\tdef\tsp/k\t0\tbbb\n' : 'history\tok\t1234\n'), urls);
    await s.turnEnded('r1');
    expect(asked).toEqual(['p/T1-C1-1-1/turns.json', 'p/T1-C1-1-1/turns.json', 'p/T1-C1-1-1', 'p/T1-C1-1-1/turn-000001.tar.gz']);
    expect(calls[1]).toMatchObject({ script: 'ws-history.sh', args: ['push', '/home/agent'], binds: [{ src: 'sp-home-r1', dst: '/home/agent', ro: true }] });
    expect(String(calls[1]!.stdin).split('\n').slice(0, 2)).toEqual(['https://t3/put', 'https://t3/put/turn-000001.tar.gz']);
    expect(s.last('p', record.key)?.history).toEqual({ ok: true, bytes: 1234 });
    const f = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tabd\tdef\tsp/k\t0\tbbb\n' : 'history\tfailed\tupload: HTTP 403\n'), urls);
    await f.s.turnEnded('r1');
    expect(f.s.last('p', record.key)?.history).toEqual({ ok: false, error: 'upload: HTTP 403' });
    const g = setup(async () => '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tabd\tdef\tsp/k\t0\tbbb\n', async () => Promise.reject(new Error('Thread history is not configured on this gateway')));
    await g.s.turnEnded('r1');
    expect(g.s.last('p', record.key)?.history).toEqual({ ok: false, error: 'Thread history is not configured on this gateway' });
  });

  it('saves one object per turn: numbered, indexed, and given the last saved manifest; a failed one never fails the history', async () => {
    const urls = async (_p: string, _t: string, o?: string) => ({ putUrl: `https://t3/${o ?? 'claude.tar.gz'}`, getUrl: 'https://t3/get' });
    let turnRow = `turn\tok\t99\t${Buffer.from('5 aa .claude/x.jsonl\n').toString('base64')}\n`;
    const { s, calls } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tnone\t-\t-\t0\t-\n' : `history\tok\t1234\n${turnRow}`), urls,
      () => ({ packages: ['ripgrep'], lock: 'L' }));
    await s.turnEnded('r1');
    const [full, turnUrl, index, ...old] = String(calls[1]!.stdin).split('\n');
    expect([full, turnUrl, old.join('\n')]).toEqual(['https://t3/claude.tar.gz', 'https://t3/turn-000001.tar.gz', '']);
    expect(JSON.parse(index!)).toMatchObject({ turn: 1, repos: { alpha: 'abc', beta: null }, toolchain: { packages: ['ripgrep'], lock: 'L' } });
    expect(s.last('p', record.key)).toMatchObject({ turn: 1, turnObject: { ok: true, bytes: 99 } });
    turnRow = 'turn\tfailed\tupload: HTTP 500\n';
    await s.turnEnded('r1');
    expect(calls[2]!.args[0]).toBe('--turn=2');
    expect(String(calls[3]!.stdin).split('\n').slice(1, 2)).toEqual(['https://t3/turn-000002.tar.gz']);
    expect(String(calls[3]!.stdin).split('\n').slice(3).join('\n')).toBe('5 aa .claude/x.jsonl\n');
    expect(s.last('p', record.key)).toMatchObject({ turn: 2, history: { ok: true, bytes: 1234 }, turnObject: { ok: false, error: 'upload: HTTP 500' } });
    turnRow = '';
    await s.turnEnded('r1');
    // the failed turn's changes go in the next: the manifest stayed where turn 1 left it
    expect(String(calls[5]!.stdin).split('\n').slice(3).join('\n')).toBe('5 aa .claude/x.jsonl\n');
    expect(s.last('p', record.key)).toMatchObject({ turn: 3, history: { ok: true }, turnObject: { ok: false, error: 'no result' } });
  });

  it('numbers turns from the bucket, so a thread that moves to another computer never writes a turn twice', async () => {
    const urls = async (_p: string, _t: string, o?: string) => ({ putUrl: `https://t3/${o ?? 'claude.tar.gz'}`, getUrl: `https://t3/${o ?? 'claude.tar.gz'}` });
    const m = Buffer.from('5 aa .claude/x.jsonl\n').toString('base64');
    const answer = async (_n: number, script: string) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tnone\t-\t-\t0\t-\n' : `history\tok\t1234\nturn\tok\t99\t${m}\n`);
    // another computer saved turns 1 to 7: this one, with no state of its own, goes on at 8 from its manifest
    const { s, calls, bucket } = setup(answer, urls, undefined, fakeBucket({ turn: 7, manifest: Buffer.from('3 bb .claude/x.jsonl\n').toString('base64') }));
    await s.turnEnded('r1');
    expect(calls[0]!.args[0]).toBe('--turn=8');
    expect(String(calls[1]!.stdin).split('\n').slice(1, 2)).toEqual(['https://t3/turn-000008.tar.gz']);
    expect(String(calls[1]!.stdin).split('\n').slice(3).join('\n')).toBe('3 bb .claude/x.jsonl\n');
    // claimed before anything of turn 8 is written, then the new manifest once its object is saved
    expect(bucket.puts.map((x) => JSON.parse(x))).toEqual([{ turn: 8, manifest: Buffer.from('3 bb .claude/x.jsonl\n').toString('base64') }, { turn: 8, manifest: m }]);
    expect(s.last('p', record.key)).toMatchObject({ turn: 8, turnObject: { ok: true }, manifest: m });
    // the bucket cannot be read: no turn numbered, no turn ref or object, the latest copy still saved
    bucket.fail = 'get';
    await s.turnEnded('r1');
    expect(calls[2]!.args[0]).toBe('/workspace');
    expect(String(calls[3]!.stdin).split('\n').slice(1, 2)).toEqual(['']);
    expect(s.last('p', record.key)).toMatchObject({ turn: 8, history: { ok: true }, turnObject: { ok: false, error: 'turn not numbered: download: HTTP 503' } });
    // nor claimed
    bucket.fail = 'put';
    await s.turnEnded('r1');
    expect(calls[4]!.args[0]).toBe('/workspace');
    expect(s.last('p', record.key)).toMatchObject({ turn: 8, turnObject: { ok: false, error: 'turn not numbered: upload: HTTP 500' } });
    // back: turn 9
    delete bucket.fail;
    await s.turnEnded('r1');
    expect(calls[6]!.args[0]).toBe('--turn=9');
  });

  it('does not verify a thread whose history was not saved', async () => {
    const urls = async () => ({ putUrl: 'https://t3/put', getUrl: 'https://t3/get' });
    const { s } = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tabd\tdef\tsp/k\t0\tbbb\n' : script === 'ws-history.sh' ? 'history\tfailed\tupload: HTTP 500\n' : 'alpha\tok\nbeta\tok\n'), urls);
    expect(await s.verify(record, Date.now())).toBe('its history is not saved: upload: HTTP 500');
    const t = setup(async (_n, script) => (script === 'ws-snapshot.sh' ? '1\tok\tabc\tdef\tsp/k\t0\tbbb\n2\tok\tabd\tdef\tsp/k\t0\tbbb\n' : script === 'ws-history.sh' ? 'history\tnone\n' : 'alpha\tok\nbeta\tok\n'), urls);
    expect(await t.s.verify(record, Date.now())).toBeUndefined(); // no transcript yet: nothing to lose
  });

  it('pulls the history into a new home with the URL on stdin, and says what it came to', async () => {
    const urls = async () => ({ putUrl: 'https://t3/put', getUrl: 'https://t3/get' });
    const { s, calls } = setup(async () => 'history\tok\t99\n', urls);
    expect(await s.pullHistory(record)).toBe('restored (99 bytes)');
    expect(calls[0]).toEqual({ script: 'ws-history.sh', args: ['pull', '/home/agent'], binds: [{ src: 'sp-home-r1', dst: '/home/agent' }], stdin: 'https://t3/get\n' });
    expect(await setup(async () => 'history\tnone\n', urls).s.pullHistory(record)).toBe('none');
    expect(await setup(async () => 'history\tkept\n', urls).s.pullHistory(record)).toBe('kept');
    expect(await setup(async () => 'history\tfailed\tdownload: HTTP 403\n', urls).s.pullHistory(record)).toBe('not restored: download: HTTP 403');
    expect(await setup(async () => '').s.pullHistory(record)).toBeUndefined(); // history not kept here
  });
});
