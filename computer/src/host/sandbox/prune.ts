// Removing a sandboxed thread nobody used for SP_FORK_RETENTION_DAYS (work
// 103, "Sequences", Prune): what workspaces/prune.ts does for a fork on the
// host, without the host running git on anything a session wrote. It is the
// second half of a `podman` host's fork keeper (host.ts); artifacts.ts is the
// first.
//
// Invariants:
// - A thread with uncommitted changes or commits on no remote is never
//   removed, unless (SP_PRUNE_CAPTURED=1, work 183) its last snapshot is newer
//   than its last use and the thread mirror holds it, read back just now. Only its container goes (`podman rm --force`, which releases the
//   image and the writable layer); its home, workspace and record stay, and
//   the next message creates the container again. Why it was kept is reported.
// - Git is asked in a helper container that sees the workspace read-only, for
//   the repositories the record names; the branch forgotten is the record's.
// - Only a thread with no runner is pruned, and nothing of it is removed but
//   in the thread's turn (thread-lock.ts), which every start takes too. Git is
//   asked before the turn; in the turn the thread is left whole if it has a
//   runner or its record was written since (every start writes it), or if a
//   `/files` script or a terminal is in it or was since git was asked; while
//   it is removed none enters (use.ts `claim`). A start
//   that arrives while the thread is removed waits for all of it, the record
//   included, and then starts a new thread; while a kept thread's container
//   is removed, it waits and resumes, creating the container again.
// - Before the workspace is touched the record loses its `repos` (workspace.ts:
//   a record has them only while the workspace is whole). So a removal that
//   fails half way leaves a thread whose next start prepares its workspace
//   again, and whose next pass here goes on removing.
// - The record is deleted last, and only when the container and the home went:
//   until then the next pass finds the thread and tries again.
// - A thread that was kept is asked about again when it was used, or an hour
//   later (a helper container per thread is not free).

import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { log } from '../../log.js';
import type { WorkspaceStatus } from '../../protocol.js';
import { retention, storageNames } from '../../workspaces/clones.js';
import { type ScriptRunner, row } from '../../workspaces/script-runner.js';
import { CLONES, type Mounts, WORKSPACE } from './mounts.js';
import type { AsRunner } from './podman.js';
import { type Bind, recreateRemoveArgs, unshareRmArgs } from './podman-args.js';
import type { Records, SandboxRecord } from './records.js';
import type { ThreadLocks } from './thread-lock.js';

type RepoStatus = WorkspaceStatus['repos'][number];

const INSPECT_TIMEOUT_MS = 60_000;
const FORGET_TIMEOUT_MS = 30_000;
const REMOVE_TIMEOUT_MS = 120_000;
const ASK_AGAIN_MS = 3600e3;

export interface PruneDeps {
  as: AsRunner;
  records: Records;
  /** The threads' turns, shared with the starts. */
  locks: ThreadLocks;
  mounts: Mounts;
  /** `sandboxScripts.helperScripts`. */
  helper(person: string, binds?: Bind[]): ScriptRunner;
  /** True while the thread of this record has a runner. */
  running(id: string): boolean;
  /** `sandboxUses.claim`: the thread, free of `/files` scripts and terminals since `since`, until the function returned is called. */
  claim(id: string, since: number): (() => void) | undefined;
  /** When the thread was last used (artifacts.ts). */
  lastUsed(r: SandboxRecord): Promise<number>;
  /** Remove: the container and its home, and what the host keeps by the id; true when both went (containers.ts). */
  remove(id: string): Promise<boolean>;
  /**
   * `snapshots.verify` (work 183): why the thread's worktrees are not known to be in the thread mirror as they are,
   * undefined when they are. Asked only with SP_PRUNE_CAPTURED=1, for a thread whose work is not all on a remote.
   */
  captured?(r: SandboxRecord, since: number): Promise<string | undefined>;
  /** Delete the thread's run directory (sweep.ts); true when it is gone. */
  deleteRun(id: string): Promise<boolean>;
  /** Resolves once no thread is starting (workspaces/start-gate.ts): each prune waits for it. */
  quiet?: () => Promise<unknown>;
  now?: () => number;
}

export type SandboxPrune = ReturnType<typeof sandboxPrune>;

const msg = (e: unknown) => (e as Error)?.message ?? String(e);

export function sandboxPrune(d: PruneDeps) {
  const { mounts: m } = d;
  const now = d.now ?? Date.now;
  /** Threads that were kept: their last use then, why, and when git was asked. */
  const kept = new Map<string, { used: number; why: string; at: number }>();

  /** Why the thread's work is not all on a remote; undefined when it is. */
  async function unsaved(r: SandboxRecord): Promise<string | undefined> {
    const ws = m.workspace(r);
    const names = Object.keys(r.repos ?? {});
    // Nothing of it on disk (a start that never made it): nothing to lose.
    if (!names.length || !(await lstat(ws).catch(() => undefined))) return undefined;
    const binds: Bind[] = [{ src: ws, dst: WORKSPACE, ro: true }, ...names.map((name) => ({ src: m.registry(r, name), dst: `${CLONES}/${name}/.git/worktrees` }))];
    const out = await d.helper(r.person, binds).run('ws-inspect.sh', ['--only=state', CLONES, WORKSPACE, ...names], { timeoutMs: INSPECT_TIMEOUT_MS });
    const reasons: string[] = [];
    names.forEach((name, i) => {
      // Answered by position, from 1.
      const [dirty, unpushed] = row(out, String(i + 1));
      // Only digits are a count: anything else (`-1`, nothing, a field the script did not print) is not zero.
      const n = /^\d+$/.test(unpushed ?? '') ? Number(unpushed) : -1;
      if (dirty !== 'clean') reasons.push(`${name} has uncommitted changes`);
      else if (n) reasons.push(n > 0 ? `${name} has ${n} unpushed commit${n > 1 ? 's' : ''}` : `${name}: cannot count unpushed commits`);
    });
    return reasons.length ? reasons.join(', ') : undefined;
  }

  const inUse = (r: SandboxRecord) => d.running(r.id) || d.records.get(r.id)?.usedAt !== r.usedAt;

  /**
   * Work 183: with SP_PRUNE_CAPTURED=1, work on no remote does not keep a thread whose last snapshot is newer than its
   * last use and read back from the mirror; restore (snapshots.ts) brings it back at the thread's next start.
   */
  async function unsavedAndUncaptured(r: SandboxRecord, used: number): Promise<string | undefined> {
    const why = await unsaved(r);
    if (!why || process.env.SP_PRUNE_CAPTURED !== '1' || !d.captured) return why;
    const not = await d.captured(r, used).catch((e) => `snapshot not verified: ${msg(e)}`);
    if (not) return `${why}; not in the thread mirror: ${not}`;
    log.info(`workspaces: ${r.key} (${r.person}): ${why}, all in the thread mirror`);
    return undefined;
  }

  /** Prune one thread, last used at `used`. Returns why it was kept; undefined when it is gone, or in use again. */
  async function prune(r: SandboxRecord, used = Date.parse(r.usedAt)): Promise<string | undefined> {
    const asked = Date.now();
    const why = await unsavedAndUncaptured(r, used);
    return d.locks.run(r.person, r.key, async () => {
      // A start had the turn since git was asked (it wrote the record), or the thread runs: what git said is old.
      if (inUse(r)) return undefined;
      // So it is when a `/files` script ran since; and from here none starts until this is over.
      const free = d.claim(r.id, asked);
      if (!free) return undefined;
      return remove(r, why).finally(free);
    });
  }

  /** In the thread's turn, the thread claimed. */
  async function remove(r: SandboxRecord, why: string | undefined): Promise<string | undefined> {
    if (why) {
      await d.as.podman(recreateRemoveArgs(r.id), { timeoutMs: REMOVE_TIMEOUT_MS, repeatable: true });
      return why;
    }
    if (!(await d.remove(r.id))) throw new Error('its container or its home was not removed');
    // From here the workspace is not whole: a start that finds this record prepares it again.
    const { repos, ...bare } = r;
    if (repos) d.records.write(bare);
    await d.as.podman(unshareRmArgs([m.workspace(r), path.dirname(m.registry(r, 'x'))]), { timeoutMs: REMOVE_TIMEOUT_MS });
    // One branch per thread, normally; a branch the session did not get from the host (`sp/…`) is not the host's to delete.
    const byBranch = new Map<string, string[]>();
    for (const [name, repo] of Object.entries(repos ?? {})) if (repo.branch.startsWith('sp/')) byBranch.set(repo.branch, [...(byBranch.get(repo.branch) ?? []), name]);
    for (const [branch, names] of byBranch) {
      const warn = (e: unknown) => log.warn(`workspaces: branch ${branch} of ${r.key} not forgotten: ${msg(e)}`);
      const out = await d.helper(r.person).run('ws-forget.sh', [CLONES, branch, ...names], { timeoutMs: FORGET_TIMEOUT_MS }).catch(warn);
      if (out === undefined) continue;
      for (const name of names) {
        try {
          row(out, name);
        } catch (e) {
          warn(new Error(`${name}: ${msg(e)}`));
        }
      }
    }
    await d.deleteRun(r.id);
    d.records.delete(r.id);
    log.info(`workspaces: pruned thread ${r.key} (${r.person}), sandbox ${r.id}`);
    return undefined;
  }

  /** Prune `person`'s threads unused for SP_FORK_RETENTION_DAYS, except those with a runner. Returns the ones kept, as housekeeping reports them. */
  async function pruneIdle(person: string): Promise<RepoStatus[]> {
    const rows: RepoStatus[] = [];
    for (const r of d.records.all()) {
      if (r.person !== person || d.running(r.id)) continue;
      const used = await d.lastUsed(r);
      if (now() - used < retention()) {
        kept.delete(r.id);
        continue;
      }
      const before = kept.get(r.id);
      let why = before && before.used === used && now() - before.at < ASK_AGAIN_MS ? before.why : undefined;
      if (!why) {
        kept.delete(r.id);
        await d.quiet?.();
        try {
          why = await prune(r, used);
          if (why) kept.set(r.id, { used, why, at: now() });
        } catch (e) {
          why = `prune failed: ${msg(e)}`; // tried again at the next pass
        }
        // Once per ask (an hour, or a use): why an idle thread stays is otherwise only in the status report.
        if (why) log.info(`workspaces: kept idle thread ${r.key} (${person}): ${why}`);
      }
      if (why) rows.push({ name: `sessions/${storageNames(r).dir}`, problem: `idle beyond retention, kept: ${why}` });
    }
    return rows;
  }

  return { prune, pruneIdle };
}
