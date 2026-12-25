// After every turn of a sandboxed thread, its worktrees to the organization's
// private mirror on Code.Storage (work 183): one commit per repository at
// `refs/threads/<thread>`, HEAD as its parent and the worktree as its tree,
// gitignored files left on the VM (bin/ws-snapshot.sh). The branch is never
// pushed: that stays the person's call. What it gives the prune that comes
// next (work 183, PR 4) is `state/snapshots/<id>.json`: when the last one
// ran and what each repository's ended as, which a thread is never deleted
// without. The file is the thread's, `<person>/<thread>.json`, and outlives its
// sandbox: a thread that comes back after the prune gets its worktrees back
// from it (`restore`).
//
// Invariants:
// - The host runs no git and reads no file a session wrote: the script runs in
//   a helper with the workspace and the thread's registries read-only, and a
//   network (it pushes). Only the helpers' token socket gives the mirror's
//   credential; a session's never does (tokens.ts).
// - One snapshot per thread at a time. A turn that ends while one runs gets
//   one more after it, so the last snapshot is never older than the last turn.
// - A failed snapshot is logged and recorded as failed, never thrown: a turn
//   does not wait for it, and the next turn's tries again.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { log } from '../../log.js';
import { safeKey } from '../../workspaces/clones.js';
import { rows, type ScriptRunner } from '../../workspaces/script-runner.js';
import { CLONES, type Mounts, WORKSPACE } from './mounts.js';
import type { Bind } from './podman-args.js';
import type { Records, SandboxRecord } from './records.js';

/** As HELPER_SECONDS: the first push of a repository sends its history. */
const SNAPSHOT_TIMEOUT_MS = 600_000;

/** A repository's snapshot: `none` when it has no GitHub origin or no commit. */
export type RepoSnapshot =
  | { ok: true; snapshot: string | 'none'; head: string; branch: string | null; leftOut: number }
  | { ok: false; error: string };

export interface SnapshotState {
  /** The thread, as its record names it. */
  key: string;
  person: string;
  /** ISO 8601: when the turn this snapshot followed was reported over; the run started then or later. */
  turnAt: string;
  /** ISO 8601: when the run ended. */
  at: string;
  /** By repository name; every repository of the record. */
  repos: Record<string, RepoSnapshot>;
}

export interface SnapshotsDeps {
  records: Records;
  mounts: Mounts;
  /** `sandboxScripts.helperScripts`. */
  helper(person: string, binds: Bind[]): ScriptRunner;
  /** `sandboxScripts.sessionScripts`: the scripts in a thread's running container. */
  scripts(id: string): ScriptRunner;
  /** `$SP_DATA/state/snapshots`: `<person>/<thread>.json`, kept past the thread's sandbox, as restore needs it. */
  dir: string;
}

/** The first turn waits on it: the fetch is mostly what the clone lacks (alternates), a whole history at worst. */
const RESTORE_FETCH_TIMEOUT_MS = 180_000;
const RESTORE_TIMEOUT_MS = 120_000;

export type SandboxSnapshots = ReturnType<typeof sandboxSnapshots>;

/** Read the script's lines, by the worktree's position, into each repository's snapshot. */
export function parseSnapshot(out: string, names: string[]): Record<string, RepoSnapshot> {
  const by = rows(out);
  return Object.fromEntries(
    names.map((name, i) => {
      const [status, ...f] = by.get(String(i + 1)) ?? ['failed', 'no result'];
      if (status !== 'ok') return [name, { ok: false, error: f[0] || 'failed' }];
      const [snapshot = 'none', head = '-', branch = '-', left = '0'] = f;
      return [name, { ok: true, snapshot, head, branch: branch === '-' ? null : branch, leftOut: Number(left) || 0 }];
    }),
  );
}

export function sandboxSnapshots(d: SnapshotsDeps) {
  mkdirSync(d.dir, { recursive: true, mode: 0o700 });
  const file = (person: string, key: string) => {
    if (!/^[A-Za-z0-9._-]+$/.test(person) || person.startsWith('.')) throw new Error(`bad person: ${person}`);
    return path.join(d.dir, person, `${safeKey(key)}.json`);
  };
  /** Threads with a snapshot running, and whether a turn ended since it started. */
  const running = new Map<string, { again: string | undefined }>();

  function read(person: string, key: string): SnapshotState | undefined {
    try {
      return JSON.parse(readFileSync(file(person, key), 'utf8')) as SnapshotState;
    } catch {
      return undefined;
    }
  }

  function write(s: SnapshotState) {
    const f = file(s.person, s.key);
    mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    writeFileSync(`${f}.tmp`, JSON.stringify(s) + '\n', { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
  }

  /** One run for the record as it is now. Never rejects. */
  async function run(r: SandboxRecord, turnAt: string): Promise<SnapshotState> {
    const names = Object.keys(r.repos ?? {});
    let repos: Record<string, RepoSnapshot>;
    if (!names.length) repos = {};
    else {
      const binds: Bind[] = [
        { src: d.mounts.workspace(r), dst: WORKSPACE, ro: true },
        ...names.map((name) => ({ src: d.mounts.registry(r, name), dst: `${CLONES}/${name}/.git/worktrees`, ro: true })),
      ];
      try {
        const out = await d.helper(r.person, binds).run('ws-snapshot.sh', [WORKSPACE, safeKey(r.key), ...names], { timeoutMs: SNAPSHOT_TIMEOUT_MS });
        repos = parseSnapshot(out, names);
      } catch (e) {
        const error = String((e as Error)?.message ?? e);
        repos = Object.fromEntries(names.map((n) => [n, { ok: false as const, error }]));
      }
    }
    const s: SnapshotState = { key: r.key, person: r.person, turnAt, at: new Date().toISOString(), repos };
    write(s);
    const failed = Object.entries(repos).filter(([, x]) => !x.ok);
    if (failed.length) log.warn(`snapshot of thread ${r.key} (${r.person}): ${failed.map(([n, x]) => `${n}: ${(x as { error: string }).error}`).join('; ')}`);
    return s;
  }

  /**
   * Bring back what the thread's last snapshot holds into worktrees `names` that ws-add.sh just made (a thread whose
   * workspace was pruned): the snapshot fetched from the mirror in a helper, then laid over HEAD in the thread's
   * container (bin/ws-restore-fetch.sh, bin/ws-restore.sh). Resolves with what each repository with a snapshot came
   * to; never rejects. A worktree with changes of its own is left as it is.
   */
  async function restore(id: string, r: SandboxRecord, names: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const last = read(r.person, r.key);
    const want = names.flatMap((name) => {
      const x = last?.repos[name];
      return x?.ok && x.snapshot !== 'none' ? [{ name, ...x }] : [];
    });
    if (!want.length) return out;
    const thread = safeKey(r.key);
    try {
      const binds: Bind[] = [{ src: d.mounts.workspace(r), dst: WORKSPACE }];
      const fetched = rows(await d.helper(r.person, binds).run('ws-restore-fetch.sh', [WORKSPACE, thread, ...want.map((x) => `${x.name}=${x.snapshot}`)], { timeoutMs: RESTORE_FETCH_TIMEOUT_MS }));
      for (const x of want) {
        const [status, why] = fetched.get(x.name) ?? ['failed', 'no result'];
        if (status !== 'ok') out.set(x.name, `not restored: ${why || 'failed'}`);
      }
      const ready = want.filter((x) => !out.has(x.name));
      if (ready.length) {
        const args = ready.map((x) => `${x.name}=${x.snapshot}:${x.head}:${x.branch ?? '-'}`);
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
   * Why the thread's worktrees are not known to be in the mirror as they are now; undefined when they are. The last
   * snapshot must be newer than `since` (else one runs now), ok for every repository of the record, and read back:
   * the mirror's ref fetched in a helper (into its own /tmp, nothing written to the workspace) must be that snapshot.
   */
  async function verify(r: SandboxRecord, since: number): Promise<string | undefined> {
    const names = Object.keys(r.repos ?? {});
    let s = read(r.person, r.key);
    if (!s || Date.parse(s.at) < since) {
      await turnEnded(r.id);
      s = read(r.person, r.key);
    }
    if (!s || Date.parse(s.at) < since) return 'no snapshot since its last use';
    const not: string[] = [];
    const want: string[] = [];
    for (const name of names) {
      const x = s.repos[name];
      if (!x) not.push(`${name} has no snapshot`);
      else if (!x.ok) not.push(`${name}'s snapshot failed: ${x.error}`);
      else if (x.snapshot === 'none') not.push(`${name} has no GitHub origin to mirror`);
      else want.push(`${name}=${x.snapshot}`);
    }
    if (not.length || !want.length) return not.join(', ') || undefined;
    try {
      const out = rows(await d.helper(r.person, []).run('ws-restore-fetch.sh', ['/tmp/verify', safeKey(r.key), ...want], { timeoutMs: RESTORE_FETCH_TIMEOUT_MS }));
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

  return {
    verify,
    /** The last snapshot of this person's thread, or undefined when none ran. */
    last: read,
    restore,
    /**
     * A turn of the thread with this sandbox id ended: snapshot it now, or once the one running is written. Resolves
     * when the runs this call started are written (at once when one was running); never rejects.
     */
    turnEnded,
  };
}
