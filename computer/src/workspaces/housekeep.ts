// Housekeeping of a person's workspace (work 045; split out of index.ts for
// work 103): the periodic pass (clone what is missing, fetch and fast-forward
// the rest, prune idle forks and their build directories), and the fetch after
// a push to the branch forks start from.
//
// Invariants:
// - A periodic pass syncs a person's clones in at most two script runs
//   (ws-syncall.sh): one fetches them all, the other fast-forwards those behind,
//   under their worktree locks. On a `podman` host each run is a helper
//   container, and every container waits on Podman's one storage lock, which
//   sessions' starts wait on too: never one container per repository and step.
// - The pass's fetch runs outside the clones' fetch lanes (a lane held for a
//   whole pass would keep a fork's fetch waiting for minutes); git's own ref
//   locks keep two fetches of one clone safe, and the loser fetches next pass.
// - At most HOUSEKEEPING_FETCHES passes fetch at once on the host, and at most
//   as many fetches after a push, each in its clone's fetch lane.
// - One pass per person at a time.
// - Every person with a directory on the host has their forks kept (pruned),
//   not only the people the gateway names: those are Slack's, and a member
//   with no Slack identity (work 084, `user-<id>`) or a directory whose person
//   is gone would otherwise keep every thread forever (work 180). Such a
//   directory gets the fork keeper alone: no clone, fetch or report.
// - A clone's checkout is only ever fast-forwarded: never when it is on another
//   branch, has local changes or has diverged.

import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { log } from '../log.js';
import { HOST_DATA, type Person, type WorkspaceStatus } from '../protocol.js';
import { definitionOf } from './bot-definition.js';
import { isLazy, loadDefinition, type RepoDef, repoSlug, workspacesEnabled } from './definition.js';
import { mkdir } from './as-runner.js';
import {
  cloneRepo, copyRootFiles, defaultBranch, errText, type FetchTrigger, fetchedAt, fetchErrorOf, fetchErrorType, fetchInterval, fetchLane, fetchSucceeded, fetchTimeout, freshness,
  HOUSEKEEPING_FETCHES, holding, isClone, knownBranch, observe, observed, personRoot, rememberBranch, scriptsFor, scriptsIn, serial, workspaceDir,
} from './clones.js';
import { limit } from './fetch-schedule.js';
import { syncKnowledgeHooks } from './knowledge-hooks.js';
import { pruneIdleArtifacts } from './idle.js';
import { pruneForks } from './prune.js';
import { row, rows } from './script-runner.js';
import { starts } from './start-gate.js';

type RepoStatus = WorkspaceStatus['repos'][number];

const housekeepingFetch = limit(HOUSEKEEPING_FETCHES);
const housekeepingPass = limit(HOUSEKEEPING_FETCHES);
/**
 * A run of ws-syncall.sh for `n` clones: for each its fetch (fetchTimeout), the question for its base (20 s) and 60 s
 * for the rest. The script's own limits on the rest add up to more, several minutes for a clone where every look and
 * question takes as long as it may: enough of those, and the run is stopped here. Then no clone's answer is read,
 * those already fetched included: each is reported as failed, and the next pass asks again.
 */
const syncAllTimeout = (n: number) => n * (fetchTimeout() + 80e3) + 60e3;

/** A fast-forward's fields (ws-sync.sh `--only=forward`): `ff` is a string that says why not, `true` that it moved; `head` is origin/<b>, short. */
function forwarded([state, head, why]: string[]): { ff: string | boolean | undefined; head?: string } {
  return { ff: state === 'moved' ? true : state === 'current' ? undefined : why, head: head || undefined };
}

/** Fast-forward the checkout (ws-sync.sh). Bounded like a fetch: the merge downloads contents on a partial clone. */
async function fastForward(clone: string, remote: string, b: string): Promise<{ ff: string | boolean | undefined; head?: string }> {
  const { s, repo } = scriptsFor(clone);
  return forwarded(row(await s.run('ws-sync.sh', ['--only=forward', s.clones, repo, b, remote], { timeoutMs: fetchTimeout() }), repo));
}

/**
 * Clone if missing (eager only), else fetch --prune (in the clone's fetch
 * lane, at most HOUSEKEEPING_FETCHES at once) and fast-forward the clone's
 * default branch checkout (under the worktree lock).
 */
async function syncRepo(person: Person, repo: RepoDef, trigger: FetchTrigger): Promise<RepoStatus> {
  if (repo.unpublished) return { name: repo.name, problem: 'unpublished; not cloned' };
  const clone = path.join(workspaceDir(person), repo.name);
  // Lazy and not checked out by any session yet: nothing to keep fetched. Once cloned, it is kept warm like the rest.
  if (isLazy(repo) && !isClone(clone)) return { name: repo.name };
  try {
    await cloneRepo(clone, repo);
    const b = await defaultBranch(clone, repo);
    const problems: string[] = [];
    await syncKnowledgeHooks(clone, repo).catch((e) => problems.push(`hooks: ${errText(e)}`));
    let fetchError: string | undefined;
    let ms = 0;
    await housekeepingFetch(() =>
      fetchLane(clone, async () => {
        const started = Date.now();
        const { s, repo: name } = scriptsFor(clone);
        await s.run('ws-sync.sh', ['--only=fetch', s.clones, name, '', repo.remote], { timeoutMs: fetchTimeout() }).then((out) => row(out, name)).then(
          () => fetchSucceeded(clone, started),
          (e) => (problems.push(`fetch: ${errText(e)}`), (fetchError = fetchErrorType(e))),
        );
        ms = Date.now() - started;
      }), trigger === 'pushed');
    return await serial(clone, async () => {
      const { ff, head } = await fastForward(clone, repo.remote, b).catch((e) => ({ ff: `fast-forward: ${errText(e)}`, head: undefined }));
      if (typeof ff === 'string') problems.push(ff);
      observe(() => observed().repoFetched?.({ repo: repo.name, ms, fastForwarded: ff === true, trigger, fetchError }));
      return { name: repo.name, fetchedAt: fetchedAt.get(clone), head, ...(problems.length && { problem: problems.join('; ') }) };
    });
  } catch (e) {
    return { name: repo.name, fetchedAt: fetchedAt.get(clone), problem: errText(e) };
  }
}

/**
 * syncRepo for all of a person's repositories at once (the periodic pass): clone what is missing (eager only), then
 * one ws-syncall.sh run fetches every clone and a second fast-forwards those it found behind. Rows in `defs`' order.
 */
async function syncAll(person: Person, defs: RepoDef[]): Promise<RepoStatus[]> {
  const ws = workspaceDir(person);
  const done = new Map<string, RepoStatus>();
  const ready: { repo: RepoDef; clone: string; problems: string[] }[] = [];
  await Promise.all(
    defs.map(async (repo) => {
      if (repo.unpublished) return void done.set(repo.name, { name: repo.name, problem: 'unpublished; not cloned' });
      const clone = path.join(ws, repo.name);
      // Lazy and not checked out by any session yet: nothing to keep fetched. Once cloned, it is kept warm like the rest.
      if (isLazy(repo) && !isClone(clone)) return void done.set(repo.name, { name: repo.name });
      try {
        await cloneRepo(clone, repo);
        const problems: string[] = [];
        await syncKnowledgeHooks(clone, repo).catch((e) => problems.push(`hooks: ${errText(e)}`));
        ready.push({ repo, clone, problems });
      } catch (e) {
        done.set(repo.name, { name: repo.name, fetchedAt: fetchedAt.get(clone), problem: errText(e) });
      }
    }),
  );
  const s = scriptsIn(ws);
  const secs = String(Math.ceil(fetchTimeout() / 1000));
  const lines = <R extends { repo: RepoDef }>(rs: R[], base: (r: R) => string) => rs.map((r) => `${r.repo.name}\t${r.repo.remote}\t${base(r)}\n`).join('');
  const finish = (r: (typeof ready)[number], head?: string) =>
    done.set(r.repo.name, { name: r.repo.name, fetchedAt: fetchedAt.get(r.clone), head, ...(r.problems.length && { problem: r.problems.join('; ') }) });

  const started = Date.now();
  let fetched = new Map<string, string[]>();
  if (ready.length) {
    try {
      const stdin = lines(ready, (r) => knownBranch(r.clone, r.repo) ?? '');
      fetched = rows(await housekeepingPass(() => s.run('ws-syncall.sh', ['fetch', s.clones, secs], { stdin, timeoutMs: syncAllTimeout(ready.length) })));
    } catch (e) {
      for (const r of ready) {
        r.problems.push(`fetch: ${errText(e)}`);
        observe(() => observed().repoFetched?.({ repo: r.repo.name, ms: Date.now() - started, fastForwarded: false, trigger: 'periodic', fetchError: fetchErrorType(e) }));
        finish(r);
      }
      return defs.map((d) => done.get(d.name)!);
    }
  }

  const behind: { repo: RepoDef; clone: string; problems: string[]; base: string; ms: number; fetchError?: string; head?: string }[] = [];
  for (const r of ready) {
    const [status, ...f] = fetched.get(r.repo.name) ?? [];
    if (status !== 'ok') {
      r.problems.push(status === 'failed' ? f[0] || 'failed' : `no result for ${r.repo.name}`);
      finish(r);
      continue;
    }
    const [base, fetch, ms, state, head, why] = f;
    rememberBranch(r.clone, base);
    if (fetch === 'fetched') fetchSucceeded(r.clone, started);
    if (why) r.problems.push(why);
    const fetchError = fetchErrorOf(fetch);
    if (state === 'behind') {
      behind.push({ ...r, base, ms: Number(ms) || 0, fetchError, head });
      continue;
    }
    observe(() => observed().repoFetched?.({ repo: r.repo.name, ms: Number(ms) || 0, fastForwarded: false, trigger: 'periodic', fetchError }));
    finish(r, head || undefined);
  }

  if (behind.length) {
    const out = await holding(
      behind.map((r) => r.clone),
      () => s.run('ws-syncall.sh', ['forward', s.clones, secs], { stdin: lines(behind, (r) => r.base), timeoutMs: syncAllTimeout(behind.length) }),
    ).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    for (const r of behind) {
      let ff: string | boolean | undefined;
      let head = r.head;
      try {
        if (out instanceof Error) throw out;
        ({ ff, head = r.head } = forwarded(row(out, r.repo.name)));
      } catch (e) {
        ff = `fast-forward: ${errText(e)}`;
      }
      if (typeof ff === 'string') r.problems.push(ff);
      observe(() => observed().repoFetched?.({ repo: r.repo.name, ms: r.ms, fastForwarded: ff === true, trigger: 'periodic', fetchError: r.fetchError }));
      finish(r, head || undefined);
    }
  }
  return defs.map((d) => done.get(d.name)!);
}

/** What a pass does about a person's forks: the rows of those it kept from pruning. */
export type ForkKeeper = (person: Person, active: Set<string>) => Promise<RepoStatus[]>;
let keepForks: ForkKeeper = async (person, active) => {
  const kept = await pruneForks(person);
  await pruneIdleArtifacts(path.join(personRoot(person), 'sessions'), active);
  return kept;
};
/** A `podman` host keeps forks its own way (host/sandbox/artifacts.ts): nothing here may run git or remove files in one. */
export const useForkKeeper = (f: ForkKeeper) => void (keepForks = f);

/**
 * One housekeeping pass for a person: root files, clone new repositories, fetch and
 * fast-forward the rest, report repositories removed from the definition, prune idle forks
 * and the build and dependency directories of forks idle a day, except forks in `active` (with a live runner).
 */
export async function housekeep(person: Person, active: Set<string> = new Set()): Promise<WorkspaceStatus> {
  const def = definitionOf(person);
  const ws = workspaceDir(person);
  await mkdir(ws, { recursive: true });
  await copyRootFiles(def, ws);
  const repos = await syncAll(person, def.repos);
  const defined = new Set(def.repos.map((r) => r.name));
  for (const name of (await readdir(ws)).sort()) {
    if (!defined.has(name) && isClone(path.join(ws, name))) repos.push({ name, problem: 'removed from the definition; clone kept' });
  }
  repos.push(...(await keepForks(person, active)));
  const status = { person: person.dir, repos };
  lastStatus.set(person.dir, status);
  return status;
}

/** Age of the least recently fetched clone this process fetched, in seconds. */
export function oldestFetchAgeS(now = Date.now()): number | undefined {
  const times = [...fetchedAt.values()].map(Date.parse);
  return times.length ? Math.round((now - Math.min(...times)) / 1000) : undefined;
}

const lastStatus = new Map<string, WorkspaceStatus>();
const running = new Map<string, Promise<void>>();
let reporter: ((s: WorkspaceStatus) => void) | undefined;
let activeForks: () => Set<string> = () => new Set();

/** The person directories on the host (`<SP_DATA>/people/*`) that `named` does not hold. */
export async function unnamedPeople(named: Person[], root = path.join(HOST_DATA, 'people')): Promise<Person[]> {
  const known = new Set(named.map((p) => p.dir));
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  return dirs
    .filter((d) => d.isDirectory() && !known.has(d.name) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(d.name))
    .map((d) => ({ slackUserId: '', dir: d.name, gitName: '', gitEmail: '' }));
}

/** The fork keeper alone, for a directory the gateway names no person for. */
function keepOnly(person: Person) {
  if (running.has(person.dir)) return running.get(person.dir);
  const run = starts.quiet().then(() => keepForks(person, activeForks()))
    .then(() => undefined)
    .catch((e) => log.warn(`workspaces: keeping the forks of ${person.dir}: ${errText(e)}`))
    .finally(() => running.delete(person.dir));
  running.set(person.dir, run);
  return run;
}

function cycle(person: Person) {
  const busy = running.get(person.dir);
  if (busy) return busy;
  const run = starts.quiet().then(() => housekeep(person, activeForks()))
    .then((s) => reporter?.(s))
    .catch((e) => log.warn(`workspaces: housekeeping ${person.dir}: ${errText(e)}`))
    .finally(() => running.delete(person.dir));
  running.set(person.dir, run);
  return run;
}

/**
 * Start periodic housekeeping for these people; calls `report` with each workspace's
 * status. `active` names the forks with a live runner, never pruned of build and dependency directories.
 */
export function startHousekeeping(
  people: () => Person[],
  report: (s: WorkspaceStatus) => void,
  active: () => Set<string> = () => new Set(),
): { now(): void; stop(): void } {
  reporter = report;
  activeForks = active;
  const tick = () => {
    if (!workspacesEnabled()) return;
    const named = people();
    for (const p of named) void cycle(p);
    void unnamedPeople(named).then((rest) => rest.forEach((p) => void keepOnly(p)));
  };
  tick();
  const timer = setInterval(tick, fetchInterval());
  return {
    /** A pass right away (the definition changed); people already in a pass are left to it. */
    now: tick,
    stop() {
      clearInterval(timer);
      if (reporter === report) reporter = undefined;
    },
  };
}

/**
 * A push to `ref` of one repository (by remote name, e.g. `acme/widgets`):
 * every clone of it that forks from that branch stops being fresh now. Returns
 * those clones by person. Pushes to other branches (sessions' own `sp/*`) touch nothing.
 */
export async function markPushed(repo: string, people: Person[], ref?: string): Promise<{ person: Person; repo: RepoDef }[]> {
  const want = repo.replace(/\.git$/, '').toLowerCase();
  const matches = loadDefinition().repos.filter((r) => !r.unpublished && (repoSlug(r.remote).toLowerCase() === want || r.name === repo));
  const hit: { person: Person; repo: RepoDef }[] = [];
  for (const person of people)
    for (const r of matches) {
      const clone = path.join(workspaceDir(person), r.name);
      if (!isClone(clone)) continue;
      // An unknown default branch counts as a match: fetching once too often is cheaper than a stale fork.
      const b = ref && (await defaultBranch(clone, r).catch(() => undefined));
      if (b && ref !== `refs/heads/${b}`) continue;
      freshness.pushedNow(clone);
      hit.push({ person, repo: r });
    }
  return hit;
}

/** Fetch one repository in every workspace that has it, after a push to `ref` (any branch if omitted). Returns the clones fetched. */
export async function fetchRepo(repo: string, people: Person[], ref?: string): Promise<number> {
  const hit = await markPushed(repo, people, ref);
  await Promise.all(
    people.map(async (p) => {
      const present = hit.filter((h) => h.person === p).map((h) => h.repo);
      if (!present.length) return;
      const updated = await Promise.all(present.map((r) => syncRepo(p, r, 'pushed')));
      const prev = lastStatus.get(p.dir);
      if (!prev) return;
      const status = { ...prev, repos: prev.repos.map((s) => updated.find((u) => u.name === s.name) ?? s) };
      lastStatus.set(p.dir, status);
      reporter?.(status);
    }),
  );
  return hit.length;
}
