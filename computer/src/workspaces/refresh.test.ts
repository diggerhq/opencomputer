import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Owner, RefreshTimes } from './clones.js';

// HOST_DATA is read when protocol.ts loads, so SP_DATA must be set first.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-refresh-'));
process.env.SP_DATA = data;
process.env.SP_DEFINITION = path.join(data, 'def', 'acme.json');
const { forkFetchFresh, freshness, observeWorkspaces, useScripts } = await import('./clones.js');
const { refreshClones, refsForStart, useStandby } = await import('./refresh.js');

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

afterEach(() => useStandby(undefined));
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
  it('a run that failed whole rejects nothing and marks no clone, so a start fetches for itself', async () => {
    answer = () => Promise.reject(new Error('no container'));
    await refreshClones(person);
    for (const r of ['alpha', 'beta']) {
      expect(freshness.fresh(path.join(ws, r), forkFetchFresh())).toBe(false);
    }
    expect(await refsForStart(ws, both())).toMatchObject({ stale: both(), cached: new Map() });
    expect(seen).toMatchObject([{ result: 'failed', fetched: 0 }]);
  });

  it('the standby is made after the fetch, from the heads fetched, and a start does not wait for it', async () => {
    answer = () => 'alpha\tok\tmain\tfetched\t120\t\tc0ffee\nbeta\tok\ttrunk\tfetched\t300\t\t\n';
    let made!: () => void;
    const asked: Map<string, string>[] = [];
    useStandby((_p, heads) => (asked.push(new Map(heads)), new Promise((ok) => (made = () => ok({ result: 'made', ms: 42 })))));
    const done = refreshClones(person);
    await new Promise((r) => setTimeout(r, 10));
    expect(asked).toEqual([new Map([['alpha', 'c0ffee']])]);
    expect(await refsForStart(ws, both())).toMatchObject({ stale: [], late: false }); // the fetch is done: no wait for the standby
    made();
    await done;
    expect(seen).toMatchObject([{ result: 'ran', fetched: 2, standby: 'made', standbyMs: 42 }]);
  });
});
