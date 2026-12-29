// After every turn of a sandboxed thread, its worktrees to the organization's
// private mirror on Code.Storage (work 183): per repository, at
// `refs/threads/<thread>`, only what GitHub does not have, the files that
// differ from the newest commit of HEAD's line it holds (nothing when none
// do), gitignored files left on the VM (bin/ws-snapshot.sh). The branch is never
// pushed: that stays the person's call. What it gives the prune that comes
// next (work 183, PR 4) is `state/snapshots/<id>.json`: when the last one
// ran and what each repository's ended as, which a thread is never deleted
// without. The file is the thread's, `<person>/<thread>.json`, and outlives its
// sandbox: a thread that comes back after the prune gets its worktrees back
// from it (`restore`), or from the bucket's `turns.json` (below) on a computer
// without it, as one whose data disk was deleted while parked. After the worktrees, the conversation: the home's
// transcripts to the thread's object in the organization's Tigris bucket
// (bin/ws-history.sh, a URL the gateway presigned), brought back into the
// new home of a thread whose sandbox was pruned (`pullHistory`).
//
// Each run is one numbered turn: its code at `refs/thread-turns/<thread>/<n>`
// in the mirror and its own object `turn-<n>.tar.gz` in the bucket. The count
// and the manifest of what was last saved live in the bucket (`turns.json`),
// not on this host alone, as a thread's next turn may run on another
// computer: a run claims `n` there before anything of turn `n` is written,
// and a run that cannot read or claim it numbers no turn (the latest copy
// still goes), so no turn is ever written twice.
//
// Invariants:
// - The host runs no git and reads no file a session wrote: the script runs in
//   a helper with the workspace and the thread's registries read-only, and a
//   network (it pushes). Only the helpers' token socket gives the mirror's
//   credential; a session's never does (tokens.ts).
// - Nothing of a published bot's worktrees goes to the mirror, which holds every
//   thread's unfinished work: its helpers get no credential for it. Its
//   conversation is kept as a person's, by the thread's own presigned URLs. A
//   thread of its with unpushed work therefore has no snapshot to be pruned on.
// - One snapshot per thread at a time. A turn that ends while one runs gets
//   one more after it, so the last snapshot is never older than the last turn.
// - A failed snapshot is logged and recorded as failed, never thrown: a turn
//   does not wait for it, and the next turn's tries again.

import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isBotDir } from '../../../contracts/host/subject.js';
import { log } from '../../log.js';
import { storageNames } from '../../workspaces/clones.js';
import { rows, type ScriptRunner } from '../../workspaces/script-runner.js';
import { CLONES, type Mounts, WORKSPACE } from './mounts.js';
import type { Bind } from './podman-args.js';
import type { Records, SandboxRecord } from './records.js';

/** As HELPER_SECONDS. */
const SNAPSHOT_TIMEOUT_MS = 600_000;

/**
 * A repository's snapshot: `none` when it has no GitHub origin or no commit. `base`: the newest commit of HEAD's line
 * that GitHub has (null: none), which a snapshot holds the changes from; the snapshot is the base itself when there
 * were none, and nothing was pushed. Absent in a snapshot of before, which was one commit on HEAD.
 */
export type RepoSnapshot =
  | { ok: true; snapshot: string | 'none'; head: string; branch: string | null; leftOut: number; base?: string | null }
  | { ok: false; error: string };

export interface SnapshotState {
  /** The thread, as its record names it. For people and releases before: which file is a thread's is `storageNames`' word. */
  key: string;
  person: string;
  /** ISO 8601: when the turn this snapshot followed was reported over; the run started then or later. */
  turnAt: string;
  /** ISO 8601: when the run ended. */
  at: string;
  /** By repository name; every repository of the record, none of a published bot's. */
  repos: Record<string, RepoSnapshot>;
  /** The conversation's transcripts in the organization's Tigris bucket (bin/ws-history.sh); absent where history is not set up. */
  history?: HistoryResult;
  /** The thread's count of runs (turns saved), this one's: its code at `refs/thread-turns/<thread>/<n>`, its own object `turn-<n>.tar.gz`. */
  turn?: number;
  /** This turn's object (what the transcripts gained, and its index); absent where history is not set up. */
  turnObject?: HistoryResult;
  /** ws-history.sh's manifest after the last turn object saved (base64): what the next one leaves out. */
  manifest?: string;
}

/** `none`: the home had no transcript yet. */
export type HistoryResult = { ok: true; bytes: number | 'none' } | { ok: false; error: string };

/** The bucket's `turns.json`: the count, the last saved manifest, and the repositories' last snapshots. */
type Turns = { turn: number; manifest?: string; repos?: Record<string, RepoSnapshot> };

const SHA = /^[0-9a-f]{40,64}$/;
/** `repos` as `turns.json` has it, the snapshots a restore can use (they become a script's arguments); undefined: none. */
function bucketRepos(x: unknown): Record<string, RepoSnapshot> | undefined {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return undefined;
  const ok = Object.entries(x as Record<string, unknown>).flatMap(([name, v]): [string, RepoSnapshot][] => {
    const s = v as Partial<Record<keyof Extract<RepoSnapshot, { ok: true }>, unknown>> | null;
    if (!/^[A-Za-z0-9._-]+$/.test(name) || !s || s.ok !== true) return [];
    if (typeof s.snapshot !== 'string' || !(s.snapshot === 'none' || SHA.test(s.snapshot)) || typeof s.head !== 'string' || !SHA.test(s.head)) return [];
    if (s.base !== undefined && s.base !== null && !(typeof s.base === 'string' && SHA.test(s.base))) return [];
    if (s.branch !== null && !(typeof s.branch === 'string' && /^[A-Za-z0-9._/-]+$/.test(s.branch))) return [];
    return [[name, { ok: true, snapshot: s.snapshot, head: s.head, branch: s.branch, leftOut: Number(s.leftOut) || 0, ...(s.base !== undefined && { base: s.base }) }]];
  });
  return ok.length ? Object.fromEntries(ok) : undefined;
}

/** Whose file it is: a record, or as much of one as names it. */
type Thread = Pick<SandboxRecord, 'person' | 'key'>;

export interface SnapshotsDeps {
  records: Records;
  mounts: Mounts;
  /** `sandboxScripts.helperScripts`. */
  helper(person: string, binds: Bind[]): ScriptRunner;
  /**
   * A repository's remote in the definition, '' for one it does not have (any more): which mirror a snapshot goes to
   * and comes from is not the clone's word, whose configuration a session writes. Throws when there is no definition.
   */
  remote(name: string): string;
  /** `sandboxScripts.sessionScripts`: the scripts in a thread's running container. */
  scripts(id: string): ScriptRunner;
  /**
   * The presigned URLs of the thread's history object (the gateway's, kind 'thread-history'); absent: history is not
   * kept on this computer. Rejects when the gateway cannot sign them.
   */
  history?(person: string, thread: string, object?: string): Promise<{ putUrl?: string; getUrl?: string }>;
  /** For the bucket's `turns.json` (presigned URLs, as `history`); tests replace it. */
  fetch?: typeof fetch;
  /** The thread's toolchain (packages and nixpkgs lock), for the turn's index; undefined: none. */
  toolchain?(person: string, key: string): { packages: string[]; lock?: string } | undefined;
  /** The thread's home volume (`sp-home-<id>`), a helper's bind source. */
  home(id: string): string;
  /** `$SP_DATA/state/snapshots`: `<person>/<thread>.json`, kept past the thread's sandbox, as restore needs it. */
  dir: string;
}

/** The first turn waits on it: the fetch is mostly what the clone lacks (alternates), a whole history at worst. */
const RESTORE_FETCH_TIMEOUT_MS = 180_000;
const RESTORE_TIMEOUT_MS = 120_000;
/** As HELPER_SECONDS: a long conversation's transcripts are tens of MB at most. */
const HISTORY_TIMEOUT_MS = 300_000;
/** The object's name under `<person>/<thread>/` in the bucket: Claude's and Codex's transcripts (ws-history.sh), named before Codex's were in it. */
export const HISTORY_OBJECT = 'claude.tar.gz';
/** One turn's object beside it: what the transcripts gained in that turn, and the turn's index (code, toolchain). */
export const turnObject = (n: number) => `turn-${String(n).padStart(6, '0')}.tar.gz`;
/** The thread's turn count and last saved manifest, in the bucket beside them: what any computer numbers the next turn from. */
export const TURNS_OBJECT = 'turns.json';
const TURNS_TIMEOUT_MS = 60_000;
const HOME = '/home/agent';

export type SandboxSnapshots = ReturnType<typeof sandboxSnapshots>;

/** The commit a snapshot is laid on: its base; HEAD for a snapshot of before; null when GitHub had none. */
function startOf(x: { head: string; base?: string | null }): string | null {
  return x.base === undefined ? x.head : x.base;
}

/** Read the script's lines, by the worktree's position, into each repository's snapshot. */
export function parseSnapshot(out: string, names: string[]): Record<string, RepoSnapshot> {
  const by = rows(out);
  return Object.fromEntries(
    names.map((name, i) => {
      const [status, ...f] = by.get(String(i + 1)) ?? ['failed', 'no result'];
      if (status !== 'ok') return [name, { ok: false, error: f[0] || 'failed' }];
      const [snapshot = 'none', head = '-', branch = '-', left = '0', base = '-'] = f;
      return [name, { ok: true, snapshot, head, branch: branch === '-' ? null : branch, leftOut: Number(left) || 0, base: base === '-' ? null : base }];
    }),
  );
}

export function sandboxSnapshots(d: SnapshotsDeps) {
  mkdirSync(d.dir, { recursive: true, mode: 0o700 });
  const file = (r: Thread) => {
    if (!/^[A-Za-z0-9._-]+$/.test(r.person) || r.person.startsWith('.')) throw new Error(`bad person: ${r.person}`);
    return path.join(d.dir, r.person, `${storageNames(r).dir}.json`);
  };
  /** Threads with a snapshot running, and whether a turn ended since it started. */
  const running = new Map<string, { again: string | undefined }>();

  function read(r: Thread): SnapshotState | undefined {
    try {
      return JSON.parse(readFileSync(file(r), 'utf8')) as SnapshotState;
    } catch {
      return undefined;
    }
  }

  function write(r: Thread, s: SnapshotState) {
    const f = file(r);
    mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    writeFileSync(`${f}.tmp`, JSON.stringify(s) + '\n', { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
  }

  const doFetch = d.fetch ?? fetch;

  /** The bucket's `turns.json`: `{ turn: 0 }` when there is none yet. Rejects when it cannot be read. */
  async function readTurns(person: string, thread: string): Promise<Turns> {
    const { getUrl } = await d.history!(person, thread, TURNS_OBJECT);
    if (!getUrl) throw new Error('the gateway gave no download URL');
    const res = await doFetch(getUrl, { signal: AbortSignal.timeout(TURNS_TIMEOUT_MS) });
    if (res.status === 404) return { turn: 0 };
    if (!res.ok) throw new Error(`download: HTTP ${res.status}`);
    const j = (await res.json()) as { turn?: unknown; manifest?: unknown; repos?: unknown };
    if (typeof j.turn !== 'number' || !Number.isSafeInteger(j.turn) || j.turn < 0) throw new Error('turns.json has no turn');
    const manifest = typeof j.manifest === 'string' && /^[A-Za-z0-9+/=]*$/.test(j.manifest) ? j.manifest : undefined;
    const repos = bucketRepos(j.repos);
    return { turn: j.turn, ...(manifest !== undefined && { manifest }), ...(repos && { repos }) };
  }

  /** `turns.json` in the bucket; rejects when it was not written. */
  async function writeTurns(person: string, thread: string, t: Turns): Promise<void> {
    const { putUrl } = await d.history!(person, thread, TURNS_OBJECT);
    if (!putUrl) throw new Error('the gateway gave no upload URL');
    const res = await doFetch(putUrl, { method: 'PUT', body: JSON.stringify(t), headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(TURNS_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`upload: HTTP ${res.status}`);
  }

  /**
   * This run's turn number, claimed in the bucket before anything of it is written, and the manifest to diff from:
   * the higher of the bucket's count and this host's (the bucket's manifest when it is at least as far). An error
   * when it cannot be read or claimed: then this run numbers no turn. Undefined where history is not kept.
   */
  async function claimTurn(r: SandboxRecord, prev: SnapshotState | undefined): Promise<Turns | { error: string } | undefined> {
    if (!d.history) return undefined;
    const thread = storageNames(r).dir;
    try {
      const there = await readTurns(r.person, thread);
      const here = prev?.turn ?? 0;
      const turn = Math.max(there.turn, here) + 1;
      const manifest = there.turn >= here ? there.manifest : prev?.manifest;
      await writeTurns(r.person, thread, { turn, ...(manifest !== undefined && { manifest }), ...(there.repos && { repos: there.repos }) });
      return { turn, ...(manifest !== undefined && { manifest }) };
    } catch (e) {
      return { error: `turn not numbered: ${String((e as Error)?.message ?? e)}` };
    }
  }

  /** Parse ws-history.sh's line. */
  function historyLine(out: string): HistoryResult & { kept?: boolean } {
    const [status, f] = rows(out).get('history') ?? ['failed', 'no result'];
    if (status === 'ok') return { ok: true, bytes: Number(f) || 0 };
    if (status === 'none') return { ok: true, bytes: 'none' };
    if (status === 'kept') return { ok: true, bytes: 'none', kept: true };
    return { ok: false, error: f || 'failed' };
  }

  /**
   * The home's transcripts to the bucket, the latest copy and turn `n`'s object (`index`, and what changed since
   * `manifest`); undefined where history is not kept. Never rejects.
   */
  async function pushHistory(r: SandboxRecord, n: number | undefined, index: object, manifest: string | undefined):
    Promise<{ history: HistoryResult; turnObject?: HistoryResult; manifest?: string } | undefined> {
    if (!d.history) return undefined;
    const thread = storageNames(r).dir;
    try {
      const { putUrl } = await d.history(r.person, thread);
      if (!putUrl) return { history: { ok: false, error: 'the gateway gave no upload URL' } };
      let turnUrl = '';
      let turnError: string | undefined;
      if (n !== undefined) try {
        turnUrl = (await d.history(r.person, thread, turnObject(n))).putUrl ?? '';
        if (!turnUrl) turnError = 'the gateway gave no upload URL';
      } catch (e) {
        turnError = String((e as Error)?.message ?? e);
      }
      const old = manifest ? Buffer.from(manifest, 'base64').toString('utf8') : '';
      const stdin = `${putUrl}\n${turnUrl}\n${JSON.stringify(index)}\n${old}`;
      const binds: Bind[] = [{ src: d.home(r.id), dst: HOME, ro: true }];
      const out = await d.helper(r.person, binds).run('ws-history.sh', ['push', HOME], { timeoutMs: HISTORY_TIMEOUT_MS, stdin });
      const history = historyLine(out);
      if (turnError) return { history, turnObject: { ok: false, error: turnError } };
      if (n === undefined) return { history };
      const [status, f, m] = rows(out).get('turn') ?? (history.ok && history.bytes === 'none' ? ['none'] : ['failed', 'no result']);
      if (status === 'none') return { history };
      if (status !== 'ok') return { history, turnObject: { ok: false, error: f || 'failed' } };
      return { history, turnObject: { ok: true, bytes: Number(f) || 0 }, manifest: m ?? '' };
    } catch (e) {
      return { history: { ok: false, error: String((e as Error)?.message ?? e) } };
    }
  }

  /**
   * Bring the thread's transcripts back into its home, before its runner first starts there (a thread whose home was
   * pruned): resumes the conversation. A home that has transcripts is left as it is. Resolves with what it came to; never rejects.
   */
  async function pullHistory(r: SandboxRecord): Promise<string | undefined> {
    if (!d.history) return undefined;
    let what: string;
    try {
      const { getUrl } = await d.history(r.person, storageNames(r).dir);
      if (!getUrl) throw new Error('the gateway gave no download URL');
      const binds: Bind[] = [{ src: d.home(r.id), dst: HOME }];
      const h = historyLine(await d.helper(r.person, binds).run('ws-history.sh', ['pull', HOME], { timeoutMs: HISTORY_TIMEOUT_MS, stdin: `${getUrl}\n` }));
      what = !h.ok ? `not restored: ${h.error}` : h.kept ? 'kept' : h.bytes === 'none' ? 'none' : `restored (${h.bytes} bytes)`;
    } catch (e) {
      what = `not restored: ${String((e as Error)?.message ?? e)}`;
    }
    if (what !== 'none' && what !== 'kept') (what.startsWith('restored') ? log.info : log.warn)(`history of thread ${r.key} (${r.person}): ${what}`);
    return what;
  }

  /** One run for the record as it is now. Never rejects. */
  async function run(r: SandboxRecord, turnAt: string): Promise<SnapshotState> {
    const names = isBotDir(r.person) ? [] : Object.keys(r.repos ?? {});
    const prev = read(r);
    const claim = await claimTurn(r, prev);
    const turn = claim && 'turn' in claim ? claim.turn : undefined;
    let repos: Record<string, RepoSnapshot>;
    if (!names.length) repos = {};
    else {
      const binds: Bind[] = [
        { src: d.mounts.workspace(r), dst: WORKSPACE, ro: true },
        ...names.map((name) => ({ src: d.mounts.registry(r, name), dst: `${CLONES}/${name}/.git/worktrees`, ro: true })),
      ];
      try {
        const out = await d.helper(r.person, binds).run('ws-snapshot.sh', [...(turn ? [`--turn=${turn}`] : []), WORKSPACE, storageNames(r).dir, ...names.map((name) => `${name}=${d.remote(name)}`)], { timeoutMs: SNAPSHOT_TIMEOUT_MS });
        repos = parseSnapshot(out, names);
      } catch (e) {
        const error = String((e as Error)?.message ?? e);
        repos = Object.fromEntries(names.map((n) => [n, { ok: false as const, error }]));
      }
    }
    const at = new Date().toISOString();
    const tc = d.toolchain?.(r.person, r.key);
    const index = {
      turn, at, turnAt,
      repos: Object.fromEntries(Object.entries(repos).map(([n, x]) => [n, x.ok && x.snapshot !== 'none' ? x.snapshot : null])),
      toolchain: tc ? { packages: tc.packages, lock: tc.lock ?? null } : null,
    };
    const from = claim && 'turn' in claim ? claim.manifest : prev?.manifest;
    const h = await pushHistory(r, turn, index, from);
    const history = h?.history;
    // The manifest moves on only with a turn object saved: a failed one's changes go in the next.
    const manifest = h?.turnObject?.ok ? h.manifest : from;
    // The repositories' snapshots go with it, for a computer that has no state of this thread to restore from.
    if (turn) {
      await writeTurns(r.person, storageNames(r).dir, { turn, ...(manifest !== undefined && { manifest }), repos })
        .catch((e) => log.warn(`turn ${turn} of thread ${r.key} (${r.person}): its manifest and snapshots not saved in the bucket: ${(e as Error)?.message ?? e}`));
    }
    const turnObj = claim && 'error' in claim ? { ok: false as const, error: claim.error } : h?.turnObject;
    const s: SnapshotState = { key: r.key, person: r.person, turnAt, at, repos, ...((turn ?? prev?.turn) !== undefined && { turn: turn ?? prev?.turn }),
      ...(history && { history }), ...(turnObj && { turnObject: turnObj }), ...(manifest !== undefined && { manifest }) };
    write(r, s);
    if (claim && 'error' in claim) log.warn(`thread ${r.key} (${r.person}): ${claim.error}; its latest copy still saved`);
    if (turn && h?.turnObject && !h.turnObject.ok) log.warn(`turn ${turn} of thread ${r.key} (${r.person}) not saved: ${h.turnObject.error}`);
    const failed = Object.entries(repos).filter(([, x]) => !x.ok);
    if (history && !history.ok) log.warn(`history of thread ${r.key} (${r.person}): ${history.error}`);
    if (failed.length) log.warn(`snapshot of thread ${r.key} (${r.person}): ${failed.map(([n, x]) => `${n}: ${(x as { error: string }).error}`).join('; ')}`);
    return s;
  }

  /**
   * Bring back what the thread's last snapshot holds into worktrees `names` that ws-add.sh just made (a thread whose
   * workspace was pruned): the snapshot fetched from the mirror in a helper, then laid over its base in the thread's
   * container (bin/ws-restore-fetch.sh, bin/ws-restore.sh). Resolves with what each repository with a snapshot came
   * to; never rejects. A worktree with changes of its own is left as it is.
   */
  async function restore(id: string, r: SandboxRecord, names: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const last = read(r) ?? (await lastInBucket(r));
    const want = names.flatMap((name) => {
      const x = last?.repos[name];
      return x?.ok && x.snapshot !== 'none' ? [{ name, ...x, start: startOf(x) }] : [];
    });
    for (const x of want) if (!x.start) out.set(x.name, 'not restored: GitHub has no commit to lay its changes on');
    const pushed = want.filter((x) => x.start && x.snapshot !== x.start);
    if (!want.length) return out;
    const thread = storageNames(r).dir;
    try {
      const binds: Bind[] = [{ src: d.mounts.workspace(r), dst: WORKSPACE }];
      if (pushed.length) {
        const fetched = rows(await d.helper(r.person, binds).run('ws-restore-fetch.sh', [WORKSPACE, thread, ...pushed.map((x) => `${x.name}=${x.snapshot}=${d.remote(x.name)}`)], { timeoutMs: RESTORE_FETCH_TIMEOUT_MS }));
        for (const x of pushed) {
          const [status, why] = fetched.get(x.name) ?? ['failed', 'no result'];
          if (status !== 'ok') out.set(x.name, `not restored: ${why || 'failed'}`);
        }
      }
      const ready = want.filter((x) => !out.has(x.name));
      if (ready.length) {
        const args = ready.map((x) => `${x.name}=${x.snapshot}:${x.start}:${x.branch ?? '-'}`);
        const done = rows(await d.scripts(id).run('ws-restore.sh', [WORKSPACE, thread, ...args], { timeoutMs: RESTORE_TIMEOUT_MS }));
        for (const x of ready) {
          const [status, ...f] = done.get(x.name) ?? ['failed', 'no result'];
          out.set(x.name, status === 'ok' ? `restored on ${f[0] === '-' ? 'a detached HEAD' : f[0]} at ${(f[1] ?? '').slice(0, 8)}` : `not restored: ${f[0] || 'failed'}`);
        }
      }
    } catch (e) {
      for (const x of want) if (!out.has(x.name)) out.set(x.name, `not restored: ${String((e as Error)?.message ?? e)}`);
    }
    for (const [name, what] of out) (what.startsWith('restored') ? log.info : log.warn)(`snapshot of thread ${r.key} (${r.person}), ${name}: ${what}`);
    return out;
  }

  /**
   * The last snapshot as the bucket's `turns.json` keeps it: for a computer with no state of the thread (a new data
   * disk, or the thread's first turn here). Undefined when there is none or it cannot be read.
   */
  async function lastInBucket(r: Thread): Promise<Pick<SnapshotState, 'repos'> | undefined> {
    if (!d.history) return undefined;
    try {
      const t = await readTurns(r.person, storageNames(r).dir);
      return t.repos && { repos: t.repos };
    } catch (e) {
      log.warn(`snapshot of thread ${r.key} (${r.person}): none here, and the bucket's not read: ${(e as Error)?.message ?? e}`);
      return undefined;
    }
  }

  /**
   * Why the thread's worktrees are not known to be in the mirror as they are now; undefined when they are. The last
   * snapshot must be newer than `since` (else one runs now), ok for every repository of the record, on a commit
   * GitHub has, and, where it pushed changes, read back: the mirror's ref fetched in a helper (into its own /tmp,
   * nothing written to the workspace) must be that snapshot.
   */
  async function verify(r: SandboxRecord, since: number): Promise<string | undefined> {
    const names = Object.keys(r.repos ?? {});
    let s = read(r);
    if (!s || Date.parse(s.at) < since) {
      await turnEnded(r.id);
      s = read(r);
    }
    if (!s || Date.parse(s.at) < since) return 'no snapshot since its last use';
    const not: string[] = [];
    if (d.history && !s.history?.ok) not.push(`its history is not saved${s.history && !s.history.ok ? `: ${s.history.error}` : ''}`);
    const want: string[] = [];
    for (const name of names) {
      const x = s.repos[name];
      if (!x) not.push(`${name} has no snapshot`);
      else if (!x.ok) not.push(`${name}'s snapshot failed: ${x.error}`);
      else if (x.snapshot === 'none') not.push(`${name} has no GitHub origin to mirror`);
      else if (!startOf(x)) not.push(`${name} has no commit on GitHub to lay its changes on`);
      else if (x.snapshot !== startOf(x)) want.push(`${name}=${x.snapshot}`);
    }
    if (not.length || !want.length) return not.join(', ') || undefined;
    try {
      const out = rows(await d.helper(r.person, []).run('ws-restore-fetch.sh', ['/tmp/verify', storageNames(r).dir, ...want.map((w) => `${w}=${d.remote(w.slice(0, w.indexOf('=')))}`)], { timeoutMs: RESTORE_FETCH_TIMEOUT_MS }));
      for (const w of want) {
        const name = w.slice(0, w.indexOf('='));
        const [status, why] = out.get(name) ?? ['failed', 'no result'];
        if (status !== 'ok') not.push(`${name}'s snapshot not read back: ${why || 'failed'}`);
      }
    } catch (e) {
      not.push(`snapshot not read back: ${String((e as Error)?.message ?? e)}`);
    }
    return not.join(', ') || undefined;
  }

  /** A turn of the thread with this sandbox id ended (see the returned `turnEnded`). */
  function turnEnded(id: string): Promise<void> {
    const turnAt = new Date().toISOString();
    const busy = running.get(id);
    if (busy) return void (busy.again = turnAt), Promise.resolve();
    const state = { again: undefined as string | undefined };
    running.set(id, state);
    return (async () => {
      try {
        for (let at: string | undefined = turnAt; at; ) {
          state.again = undefined;
          const r = d.records.get(id);
          if (!r) return;
          await run(r, at);
          at = state.again;
        }
      } catch (e) {
        log.warn(`snapshot of sandbox ${id}: ${(e as Error)?.message ?? e}`);
      } finally {
        running.delete(id);
      }
    })();
  }

  /**
   * Once at start: each thread's last snapshot here into the bucket's `turns.json` where it has none, as a turn before
   * this release did not write it there: a thread whose data disk is deleted restores its worktrees all the same. A
   * thread whose bucket is further on than this host, or that is snapshotting, is left to its turns. Never rejects.
   */
  async function backfill(): Promise<number> {
    if (!d.history) return 0;
    let n = 0;
    let people: string[] = [];
    try {
      people = readdirSync(d.dir);
    } catch {
      return 0;
    }
    for (const person of people) {
      let files: string[] = [];
      try {
        files = readdirSync(path.join(d.dir, person)).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const f of files) {
        const thread = f.slice(0, -'.json'.length);
        try {
          const s = JSON.parse(readFileSync(path.join(d.dir, person, f), 'utf8')) as SnapshotState;
          const repos = bucketRepos(s.repos);
          if (!repos || s.person !== person) continue;
          const there = await readTurns(person, thread);
          if (there.repos || there.turn > (s.turn ?? 0) || busy(s)) continue;
          await writeTurns(person, thread, { ...there, ...(there.manifest === undefined && s.manifest !== undefined && { manifest: s.manifest }), repos });
          n++;
        } catch (e) {
          log.warn(`snapshot of thread ${thread} (${person}) not copied to the bucket: ${(e as Error)?.message ?? e}`);
        }
      }
    }
    if (n) log.info(`snapshots: ${n} threads' last snapshot copied to the bucket`);
    return n;
  }

  /** A snapshot of the thread is running on this host. */
  function busy(s: Thread): boolean {
    for (const id of running.keys()) {
      const r = d.records.get(id);
      if (r && r.person === s.person && r.key === s.key) return true;
    }
    return false;
  }

  return {
    backfill,
    verify,
    /** The last snapshot of this person's thread, or undefined when none ran. */
    last: (person: string, key: string) => read({ person, key }),
    restore,
    pullHistory,
    /**
     * A turn of the thread with this sandbox id ended: snapshot it now, or once the one running is written. Resolves
     * when the runs this call started are written (at once when one was running); never rejects.
     */
    turnEnded,
  };
}
