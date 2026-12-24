import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Owner, RefreshTimes } from './clones.js';

// HOST_DATA is read when protocol.ts loads, so SP_DATA must be set first.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-refresh-'));
process.env.SP_DATA = data;
process.env.SP_DEFINITION = path.join(data, 'def', 'acme.json');
const { forkFetchFresh, forkFetchTimeout, freshness, observeWorkspaces, useScripts } = await import('./clones.js');
const { refreshClones, refsForStart } = await import('./refresh.js');

mkdirSync(path.join(data, 'def'), { recursive: true });
writeFileSync(process.env.SP_DEFINITION, JSON.stringify({
  name: 'acme',
  repos: [{ name: 'alpha', remote: 'https://github.com/acme/alpha' }, { name: 'beta', remote: 'https://github.com/acme/beta', branch: 'trunk' }],
}));

let n = 0;
let person: Owner;
let ws: string;
let runs: { args: string[]; stdin?: string }[];
let seen: RefreshTimes[];
let answer: () => string | Promise<string>;
const both = () => ['alpha', 'beta'].map((r) => path.join(ws, r));

beforeEach(() => {
  // A person each: freshness is kept per clone for the life of the process.
  const dir = `pat${++n}`;
  person = { dir };
  ws = path.join(data, 'people', dir, 'ws');
  for (const r of ['alpha', 'beta']) mkdirSync(path.join(ws, r, '.git'), { recursive: true });
  writeFileSync(path.join(ws, '.workspace-prepared'), 'now\n');
  runs = [];
  seen = [];
  answer = () => 'alpha\tok\tmain\tfetched\t120\t\nbeta\tok\ttrunk\tfetched\t300\t\n';
  observeWorkspaces({ clonesRefreshed: (t) => void seen.push(t) });
  useScripts(() => ({
    clones: ws, workspace: () => '',
    run: async (_s, args, o) => (runs.push({ args, stdin: o.stdin as string }), answer()),
  }));
});

describe('refreshClones', () => {
  it('fetches every clone in one run, after which a start has nothing to fetch, nor has the next request', async () => {
    await refreshClones(person);
    expect(runs).toHaveLength(1);
    expect(runs[0].args[0]).toBe('refresh');
    expect(runs[0].stdin?.split('\n').map((l) => l.split('\t')[0])).toEqual(['alpha', 'beta', '']);
    for (const r of ['alpha', 'beta']) expect(freshness.fresh(path.join(ws, r), forkFetchFresh())).toBe(true);
    expect(await refsForStart(ws, both())).toMatchObject({ stale: [], waitMs: 0, late: false, refreshAgeMs: expect.any(Number) });
    await refreshClones(person);
    expect(runs).toHaveLength(1);
    expect(seen).toMatchObject([{ result: 'ran', repos: 2, fresh: 0, fetched: 2, failed: 0, slowestMs: 300, missing: 0 }, { result: 'fresh', repos: 2, fresh: 2 }]);
  });

  it('is one run however often it is asked, and a start can wait for it', async () => {
    let release!: (s: string) => void;
    const out = answer();
    answer = () => new Promise((r) => (release = r));
    const first = refreshClones(person);
    const second = refreshClones(person);
    const start = refsForStart(ws, both());
    await vi.waitFor(() => expect(release).toBeDefined());
    release(await out);
    await Promise.all([first, second]);
    expect(await start).toMatchObject({ stale: [], cached: new Map(), late: false });
    expect(runs).toHaveLength(1);
    expect(seen.map((t) => t.result)).toEqual(['joined', 'ran']);
  });

  it('a start waits no longer than its own fetch may take, then uses the cached refs and says why', async () => {
    let release!: (s: string) => void;
    answer = () => new Promise((r) => (release = r));
    const typed = refreshClones(person);
    await vi.waitFor(() => expect(release).toBeDefined());
    vi.useFakeTimers();
    try {
      const start = refsForStart(ws, both());
      await vi.advanceTimersByTimeAsync(forkFetchTimeout());
      const refs = await start;
      expect(refs).toMatchObject({ stale: [], waitMs: forkFetchTimeout(), late: true });
      expect([...refs.cached.keys()]).toEqual(both());
      expect(refs.refreshAgeMs).toBeGreaterThanOrEqual(refs.waitMs);
    } finally {
      vi.useRealTimers();
    }
    release('');
    await typed;
  });

  it('a clone that could not be fetched keeps why, and the others are fresh', async () => {
    answer = () => 'alpha\tok\tmain\tfetched\t120\t\nbeta\tok\ttrunk\tfailed\t80\tno access\n';
    await refreshClones(person);
    expect(await refsForStart(ws, both())).toMatchObject({ stale: [], cached: new Map([[path.join(ws, 'beta'), 'no access']]) });
    expect(freshness.fresh(path.join(ws, 'alpha'), forkFetchFresh())).toBe(true);
    expect(seen).toMatchObject([{ result: 'ran', fetched: 1, failed: 1 }]);
  });

  it('a run that failed whole rejects nothing and marks no clone, so a start fetches for itself', async () => {
    answer = () => Promise.reject(new Error('no container'));
    await refreshClones(person);
    for (const r of ['alpha', 'beta']) {
      expect(freshness.fresh(path.join(ws, r), forkFetchFresh())).toBe(false);
    }
    expect(await refsForStart(ws, both())).toMatchObject({ stale: both(), cached: new Map() });
    expect(seen).toMatchObject([{ result: 'failed', fetched: 0 }]);
  });

  it('a person with no clones yet is reported as such; what is missing is made in the background', async () => {
    rmSync(ws, { recursive: true });
    answer = () => 'alpha\tok\nbeta\tok\n';
    await refreshClones(person);
    expect(seen).toMatchObject([{ result: 'empty', repos: 0, missing: 2 }]);
    expect(runs.some((r) => r.args[0] === 'refresh')).toBe(false);
  });
});
