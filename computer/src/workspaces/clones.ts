// A person's clones on a host (work 045, item S4; split out of index.ts for
// work 103): where things live under <SP_DATA>/people/<dir>, how git runs on
// them, the locks, cloning, and preparing a person's workspace. fork.ts,
// housekeep.ts and prune.ts build on this; index.ts has the overview.
//
// Invariants:
// - Worktree operations on one clone are serialized (`serial`), and so are its
//   fetches, in a separate lane (`fetchLane`, fetch-schedule.ts).
// - Git runs in the scripts bin/ws-*.sh (script-runner.ts), as the runners'
//   user (as-runner.ts), and never prompts.
// - No session waits on a clone (work 056): eager repositories are cloned in
//   the background, one preparation per person at a time.

import { execFile } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { codexNameOf } from '../codex-home.js';
import { log } from '../log.js';
import { HOST_DATA, type Person, type SessionSpec, type SessionStorage } from '../protocol.js';
import { definitionOf } from './bot-definition.js';
import { type Definition, isLazy, type RepoDef } from './definition.js';
import { command, copyFile, mkdir, writeFile } from './as-runner.js';
import { Freshness, keyedQueue } from './fetch-schedule.js';
import { syncKnowledgeHooks } from './knowledge-hooks.js';
import { hostScripts, row, type ScriptRunner } from './script-runner.js';

const exec = promisify(execFile);

// ---------------------------------------------------------------- config

/** Durations: `300` (seconds), `500ms`, `30s`, `5m`, `2h`. */
function duration(value: string | undefined, fallback: string): number {
  const m = (value || fallback).trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/);
  if (!m) return duration(fallback, fallback);
  return Number(m[1]) * { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[(m[2] ?? 's') as 'ms'];
}
export const fetchInterval = () => duration(process.env.SP_FETCH_INTERVAL, '5m');
export const fetchTimeout = () => duration(process.env.SP_FETCH_TIMEOUT, '2m');
export const forkFetchTimeout = () => duration(process.env.SP_FORK_FETCH_TIMEOUT, '5s');
/** A fork skips its fetch of a clone fetched this recently and not pushed to since (fetch-schedule.ts). */
export const forkFetchFresh = () => duration(process.env.SP_FORK_FETCH_FRESH, '60s');
export const HOUSEKEEPING_FETCHES = 4;
export const retention = () => duration(process.env.SP_FORK_RETENTION_DAYS ? `${process.env.SP_FORK_RETENTION_DAYS}d` : undefined, '14d');
const CLONE_TIMEOUT = 30 * 60e3;

// ---------------------------------------------------------------- layout

/** Whose clones: a person is their directory here. */
export type Owner = Pick<Person, 'dir'>;

/** A session key as a directory and branch name: `C0B:1791.82` → `C0B-1791-82`. */
export function safeKey(key: string) {
  return key.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** What a record on disk (a sandbox's, a fork's) names its session's files by: `diskKey`. */
export interface DiskKey {
  key: string;
  codexName?: string;
}

const derived = (key: string): SessionStorage => ({ dir: safeKey(key), codexName: codexNameOf(key) });

/** The names of a session's files, from its record: what its spec said (`storage`) when the record was made. */
export function storageNames(r: DiskKey): SessionStorage {
  return { dir: safeKey(r.key), codexName: r.codexName ?? derived(r.key).codexName };
}

/**
 * What a record says of a session's files. `key` is the seed its names were made from when the spec still has it, as the
 * release before protocol 9 finds a thread by it after a rollback; else the directory's own name, and the Codex name beside it.
 */
export function diskKey({ sessionId, storage, delivery }: Pick<SessionSpec, 'sessionId' | 'storage' | 'delivery'>): DiskKey {
  const seeds = [...(delivery.mode === 'slack' ? [delivery.buttonAddress] : []), sessionId];
  const key = seeds.find((k) => derived(k).dir === storage.dir && derived(k).codexName === storage.codexName);
  if (key) return { key };
  // Never a path from the wire unchecked: a name that is not one component would leave the person's directory.
  if (!storage.dir || safeKey(storage.dir) !== storage.dir || !/^[0-9a-f]{24}$/.test(storage.codexName)) throw new Error(`bad storage names for ${sessionId}`);
  return { key: storage.dir, codexName: storage.codexName };
}

/** Root of a person's area on the host: <SP_DATA>/people/<dir>. */
export function personRoot(person: Owner): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(person.dir)) throw new Error(`bad person dir: ${person.dir}`);
  return path.join(HOST_DATA, 'people', person.dir);
}
export const workspaceDir = (person: Owner) => path.join(personRoot(person), 'ws');
/** `name`: a storage directory, or the key it was made from. */
export const forkDir = (person: Owner, name: string) => path.join(personRoot(person), 'sessions', safeKey(name));

// ---------------------------------------------------------------- git

/** Git on the host itself: only what no script does (prune.ts removes a worktree with it). */
export async function git(cwd: string, args: string[], timeout = 0) {
  const c = command('git', args, { GIT_TERMINAL_PROMPT: '0' });
  return (await exec(c.cmd, c.args, { cwd, timeout, env: c.env, maxBuffer: 20 << 20 })).stdout.trim();
}
let scripts: (clonesDir: string) => ScriptRunner = hostScripts;
/** Who runs the scripts for a clones directory: the host itself unless told otherwise (a `podman` host: a helper container, host/sandbox/scripts.ts). */
export const useScripts = (f: (clonesDir: string) => ScriptRunner) => void (scripts = f);
/** The scripts (script-runner.ts) for the clones directory this clone is in, and its name there. */
export const scriptsFor = (clone: string) => ({ s: scripts(path.dirname(clone)), repo: path.basename(clone) });
/** The scripts for a whole clones directory (a person's `ws`): one run for many of its clones. */
export const scriptsIn = (clonesDir: string) => scripts(clonesDir);
export function errText(e: any): string {
  if (e?.killed) return 'timed out';
  const lines = String(e?.stderr || e?.message || e).trim().split('\n').filter(Boolean);
  return lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.pop() ?? 'failed';
}
/** A clone has a `.git` directory. Never followed: a session can write in a clone. */
export const isClone = (dir: string) => {
  try {
    return lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false; // `dir` is a file (ENOTDIR), or cannot be looked into
  }
};
/** ws-syncall.sh's word for how a clone's fetch went, as telemetry's error type; none when it was fetched. */
export const fetchErrorOf = (word: string | undefined) => (word === 'fetched' ? undefined : word === 'timeout' ? 'timeout' : 'git_fetch');
export const fetchErrorType = (e: unknown) => ((e as { killed?: boolean })?.killed ? 'timeout' : 'git_fetch');

/** Timings the host agent reports as telemetry (work 054); calls never affect the work. */
export interface WorkspaceObserver {
  repoForked?(t: { repo: string; ms: number; fetchMs: number; worktreeMs: number; lockWaitMs: number; fetchSkipped: boolean; fetchError?: string }): void;
  repoFetched?(t: { repo: string; ms: number; fastForwarded: boolean; trigger: FetchTrigger; fetchError?: string }): void;
  clonesRefreshed?(t: RefreshTimes & { person: string }): void;
}
/** One request to refresh a person's clones (refresh.ts); `ms` is 0 when it did nothing. */
export interface RefreshTimes {
  /** ran; fresh: nothing was old enough to fetch; joined: one was running already; empty: the person has no clones yet. */
  result: 'ran' | 'fresh' | 'joined' | 'empty' | 'failed';
  ms: number;
  /** The person's clones, and of them those left alone, fetched and failed. */
  repos: number;
  fresh: number;
  fetched: number;
  failed: number;
  /** The slowest repository's fetch; the rest of `ms` is the wait for a turn and starting the script. */
  slowestMs: number;
  queuedMs: number;
  /** Eager clones the person did not have, now being made in the background. */
  missing: number;
}
/** Why a clone was fetched ahead of a fork: housekeeping's periodic pass, a push to the branch it forks from, or its person typing (refresh.ts). */
export type FetchTrigger = 'periodic' | 'pushed' | 'typing';
let observer: WorkspaceObserver = {};
export const observeWorkspaces = (o: WorkspaceObserver) => void (observer = o);
/** The observer now (fork.ts and housekeep.ts report through it). */
export const observed = () => observer;
export const observe = (f: () => void) => {
  try {
    f();
  } catch {}
};

// One queue per clone: no concurrent clone, worktree add, prune or fast-forward on the same repository.
export const serial = keyedQueue();
/** `fn` with every one of these clones' worktree locks held, taken in one order whoever asks. */
export const holding = <T>(clones: string[], fn: () => Promise<T>): Promise<T> =>
  [...new Set(clones)].sort().reduceRight<() => Promise<T>>((inner, c) => () => serial(c, inner), fn)();
// Fetches have their own lane per clone, so worktree operations never wait behind one.
export const fetchLane = keyedQueue();
export const freshness = new Freshness();

const branches = new Map<string, string>();
export async function defaultBranch(clone: string, repo: RepoDef) {
  if (repo.branch) return repo.branch;
  const cached = branches.get(clone);
  if (cached) return cached;
  const { s, repo: name } = scriptsFor(clone);
  const [b] = row(await s.run('ws-sync.sh', ['--only=base', s.clones, name, '', repo.remote], { timeoutMs: fetchTimeout() }), name);
  branches.set(clone, b);
  return b;
}

/** The branch a clone's forks start from, when known without a script: the definition's, or one found before. */
export const knownBranch = (clone: string, repo: RepoDef) => repo.branch ?? branches.get(clone);
/** A branch a script found (housekeep.ts `syncAll`), so later calls of defaultBranch need none. */
export const rememberBranch = (clone: string, b: string) => void (b && branches.set(clone, b));

/** When each clone was last fetched by this process, for its status (housekeep.ts). */
export const fetchedAt = new Map<string, string>();
/** A fetch of `clone` that started at `startedAt` (epoch ms) went through: the one way a clone becomes fresh. */
export function fetchSucceeded(clone: string, startedAt: number) {
  fetchedAt.set(clone, new Date().toISOString());
  freshness.fetchedFrom(clone, startedAt);
}
/** The clone was removed (host/sandbox/bots.ts): nothing known of it holds for another made in its place. */
export function forgetClone(clone: string) {
  branches.delete(clone);
  fetchedAt.delete(clone);
}
const PREPARED_FILE = '.workspace-prepared';

/** `wanted`: asked once the clone's turn has come, as what was ahead of it may have taken the repository away. */
export async function cloneRepo(clone: string, repo: RepoDef, wanted: () => boolean = () => true): Promise<boolean> {
  return serial(clone, async () => {
    if (!wanted()) throw new Error(`${repo.name} is no longer in this workspace`);
    if (isClone(clone)) return false;
    const t0 = Date.now();
    const setup = repo.setup ?? [];
    const cloned = () => {
      fetchSucceeded(clone, t0);
      log.info(`workspaces: cloned ${repo.name} into ${clone} in ${Date.now() - t0} ms`);
    };
    // A lazy repository is cloned while a session waits: blobs come on demand (checkout fetches HEAD's).
    // The clone and each setup command may take CLONE_TIMEOUT.
    const { s, repo: name } = scriptsFor(clone);
    const args = [s.clones, name, repo.remote, isLazy(repo) ? 'blob:none' : '', repo.branch ?? '', ...setup];
    await s.run('ws-clone.sh', args, { timeoutMs: CLONE_TIMEOUT * (1 + setup.length) }).then((out) => row(out, name)).catch((e) => {
      if (isClone(clone)) cloned(); // a setup command failed: the clone is there, and is not made again
      throw e;
    });
    cloned();
    return true;
  });
}

export async function copyRootFiles(def: Definition, dir: string) {
  for (const [target, source] of Object.entries(def.rootFiles)) {
    const dest = path.join(dir, target);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(source, dest).catch((e) => log.warn(`workspaces: root file ${target}: ${errText(e)}`));
  }
}

// ---------------------------------------------------------------- workspace

/** Ensure the person's workspace exists (clone its eager repositories if missing). Idempotent; nothing waits on it. */
export async function ensureWorkspace(person: Owner): Promise<void> {
  const def = definitionOf(person);
  const ws = workspaceDir(person);
  await mkdir(ws, { recursive: true });
  await copyRootFiles(def, ws);
  const failed: string[] = [];
  await Promise.all(
    def.repos
      .filter((r) => !r.unpublished && !isLazy(r))
      .map((r) =>
        (async () => {
          await cloneRepo(path.join(ws, r.name), r);
          await syncKnowledgeHooks(path.join(ws, r.name), r);
        })().catch((e) => {
          failed.push(`${r.name}: ${errText(e)}`);
        }),
      ),
  );
  // Housekeeping keeps retrying missing eager repositories in the background.
  await writeFile(path.join(ws, PREPARED_FILE), new Date().toISOString() + '\n');
  if (failed.length) throw new Error(`workspace ${person.dir}: ${failed.join('; ')}`);
}

// One background preparation per person at a time: forks in a row must not stack clones of the same failing repository.
const preparing = new Map<string, Promise<void>>();
/** ensureWorkspace without waiting: for forks, and for people the gateway just added. */
export function prepareInBackground(person: Owner) {
  if (preparing.has(person.dir)) return;
  const run = ensureWorkspace(person)
    .catch((e) => log.warn(`workspaces: ${errText(e)}`))
    .finally(() => preparing.delete(person.dir));
  preparing.set(person.dir, run);
}

export function workspacePrepared(person: Owner): boolean {
  return existsSync(path.join(workspaceDir(person), PREPARED_FILE));
}
