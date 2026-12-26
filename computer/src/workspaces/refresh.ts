// Fetching a person's clones while they type a new thread's first message
// (work 184): the app says so with the first keystrokes, and by the time the
// message is sent the thread's worktrees come from refs fetched a moment ago,
// with no fetch on the start's path.
//
// Invariants:
// - Nothing depends on it: a refresh that never came, failed or is late leaves
//   a start to fetch for itself, as before.
// - One refresh per person at a time, at most REFRESHES people at once, one
//   script run each (a `podman` host makes a helper container per run), with
//   its clones fetched in parallel.
// - It only fetches. Checkouts, forks and worktrees are not touched, and git's
//   own ref locks keep it safe beside housekeeping's fetches. After the fetch
//   (and once a start no longer waits for it) a `podman` host makes or moves
//   forward the person's standby workspace (`useStandby`,
//   host/sandbox/standby.ts), which a start may take; it is reported with the
//   refresh.
// - What a start does about its clones is decided here alone (`refsForStart`):
//   it waits for a refresh that is running rather than fetching the same refs
//   beside it, for no longer than a start's own fetch may take, and it takes
//   the cached refs of a clone a refresh just failed to fetch. Else one
//   repository nobody can fetch would make every start fetch. In a container
//   one flag covers the run (ws-add.sh), so there such a clone is tried again
//   after all when another one is stale.

import path from 'node:path';
import { log } from '../log.js';
import {
  errText, fetchErrorOf, fetchErrorType, fetchSucceeded, forkFetchFresh, forkFetchTimeout, freshness, isClone, knownBranch, observe, observed, type Owner,
  prepareInBackground, type RefreshTimes, rememberBranch, scriptsIn, type StandbyMade, workspaceDir, workspacePrepared,
} from './clones.js';
import { isLazy, loadDefinition } from './definition.js';
import { limit } from './fetch-schedule.js';
import { rows } from './script-runner.js';

const REFRESHES = 4;
/** Each clone's fetch; a start waits for less (forkFetchTimeout). */
const FETCH_SECONDS = 20;
const turn = limit(REFRESHES);
/** By clones directory: the refresh running, which never rejects, and when the last one that fetched started. */
const running = new Map<string, Promise<void>>();
const startedAt = new Map<string, number>();

/** What a start does about the refs of its clones, and what it cost to know. */
export interface StartRefs {
  /** The clones to fetch. */
  stale: string[];
  /** The clones to take from cached refs though they are not fresh, each with why it could not be fetched. */
  cached: Map<string, string>;
  /** The wait for a refresh still running (0: none was, or every clone was fresh), and whether it was given up on. */
  waitMs: number;
  late: boolean;
  /** Since the person's last refresh started; absent when this host made none. */
  refreshAgeMs?: number;
}

/** Decide for the clones a start is about to make worktrees of, all in `clonesDir`; waits for a refresh of them that is running. */
export async function refsForStart(clonesDir: string, clones: string[]): Promise<StartRefs> {
  const states = () => clones.map((clone) => ({ clone, state: freshness.state(clone, forkFetchFresh()) }));
  const run = running.get(clonesDir);
  const asked = Date.now();
  const waits = run && states().some((c) => c.state === 'stale');
  const late = waits ? !(await within(run, forkFetchTimeout())) : false;
  const now = Date.now();
  const refs: StartRefs = { stale: [], cached: new Map(), waitMs: waits ? now - asked : 0, late };
  const started = startedAt.get(clonesDir);
  if (started !== undefined) refs.refreshAgeMs = now - started;
  for (const { clone, state } of states()) {
    if (state === 'fresh') continue;
    if (state !== 'stale') refs.cached.set(clone, state.failed);
    // The refresh is still at it: a fetch beside it would only fight over the refs' locks.
    else if (late) refs.cached.set(clone, 'timed out waiting for a fetch');
    else refs.stale.push(clone);
  }
  return refs;
}

/** Whether `run` ended within `ms`. */
async function within(run: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  return Promise.race([run.then(() => true), late]).finally(() => clearTimeout(timer));
}

/** Who makes a person's standby workspace after a refresh: nobody unless told (a `podman` host: host/sandbox/standby.ts). `heads`: origin/<base> of each clone fetched, by repository. */
let standby: ((person: Owner, heads: Map<string, string>) => Promise<StandbyMade>) | undefined;
export const useStandby = (f: typeof standby) => void (standby = f);

const NOTHING = { ms: 0, repos: 0, fresh: 0, fetched: 0, failed: 0, slowestMs: 0, queuedMs: 0, missing: 0 };

/** Fetch the person's clones whose refs would not stay fresh for long; resolves when done. Rejects only for a directory that is no person's. */
export async function refreshClones(person: Owner): Promise<void> {
  const ws = workspaceDir(person);
  const report = (t: RefreshTimes) => observe(() => observed().clonesRefreshed?.({ ...t, person: person.dir }));
  const busy = running.get(ws);
  if (busy) {
    report({ ...NOTHING, result: 'joined' });
    return busy;
  }
  const asked = Date.now();
  const heads = new Map<string, string>();
  const fetched = refresh(person, ws, heads).catch((e): RefreshTimes => {
    // No clone is marked, so a start fetches for itself.
    log.warn(`workspaces: refreshing the clones of ${person.dir} (${fetchErrorType(e)}): ${errText(e)}`);
    return { ...NOTHING, result: 'failed', ms: Date.now() - asked };
  });
  // What a start waits for is the fetch; the standby after it is not on a start's path here (a take waits for it in its own lane).
  const run = fetched.then(() => {}).finally(() => running.delete(ws));
  running.set(ws, run);
  const make = standby;
  return fetched
    .then(async (t): Promise<RefreshTimes> => {
      if (!make || t.result === 'failed') return t;
      const s = await make(person, heads).catch((): StandbyMade => ({ result: 'failed', ms: 0 }));
      return { ...t, standby: s.result, standbyMs: s.ms };
    })
    .then(report);
}

/** One refresh: which clones need it, the script's run, and what came of each clone; `heads` gets origin/<base> of each clone fetched. */
async function refresh(person: Owner, ws: string, heads: Map<string, string>): Promise<RefreshTimes> {
  const defs = loadDefinition().repos.filter((r) => !r.unpublished);
  const clones = defs.map((repo) => ({ repo, clone: path.join(ws, repo.name) })).filter((c) => isClone(c.clone));
  const missing = defs.filter((r) => !isLazy(r) && !clones.some((c) => c.repo === r)).length;
  if (missing || !workspacePrepared(person)) prepareInBackground(person);
  // Half the window: the app asks again while the person keeps typing, and refs about to go stale are fetched then.
  const stale = clones.filter((c) => !freshness.fresh(c.clone, forkFetchFresh() / 2));
  const t = { ...NOTHING, repos: clones.length, fresh: clones.length - stale.length, missing };
  if (!stale.length) return { ...t, result: clones.length ? 'fresh' : 'empty' };

  const asked = Date.now();
  return turn(async () => {
    const started = Date.now();
    startedAt.set(ws, started);
    t.queuedMs = started - asked;
    const s = scriptsIn(ws);
    const stdin = stale.map((c) => `${c.repo.name}\t${knownBranch(c.clone, c.repo) ?? ''}\n`).join('');
    const out = rows(await s.run('ws-syncall.sh', ['refresh', s.clones, String(FETCH_SECONDS)], { stdin, timeoutMs: (FETCH_SECONDS + 20) * 1000 }));
    for (const { repo, clone } of stale) {
      const [status, ...f] = out.get(repo.name) ?? [];
      const [branch, fetch, took, why, at] = status === 'ok' ? f : ['', 'failed', '0', f[0] || 'no result'];
      const ms = Number(took) || 0;
      rememberBranch(clone, branch);
      if (at) heads.set(repo.name, at);
      if (fetch === 'fetched') {
        t.fetched++;
        fetchSucceeded(clone, started);
      } else {
        t.failed++;
        freshness.failedFrom(clone, started, why || 'fetch failed');
        log.warn(`workspaces: refreshing ${repo.name} for ${person.dir}: ${why}`);
      }
      t.slowestMs = Math.max(t.slowestMs, ms);
      observe(() => observed().repoFetched?.({ repo: repo.name, ms, fastForwarded: false, trigger: 'typing', fetchError: fetchErrorOf(fetch) }));
    }
    return { ...t, result: 'ran', ms: Date.now() - asked };
  });
}
