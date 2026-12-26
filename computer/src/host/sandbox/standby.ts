// A person's standby workspace on a `podman` host: the worktrees a new thread
// of theirs gets, made while they type its first message (the refresh that
// `/prepare` starts, workspaces/refresh.ts), so that its start moves them into
// its place instead of checking them out. Only ws-add.sh's last step, a
// `git switch` onto the thread's branch, is left on the start's path.
//
// Layout (mounts.ts `standby`): `<person>/standby/ws`, the workspace, and
// `<person>/standby/wt/<repo>`, its registry of each clone, beside `sessions`
// and `wt`. bin/ws-standby.sh makes it in a helper container that mounts them
// where a thread's container mounts its workspace and registries, so every
// git pointer in it names a path that holds in the thread's container too:
// a take is two renames and nothing to repair.
//
// Invariants:
// - At most one per person. It holds what every new thread of the person may
//   have (the definition's repositories they have a clone of), on a detached
//   HEAD at origin/<base>; nothing of what is typed, nothing of a thread.
// - The host runs no git in it and writes no file in it: the helper makes and
//   moves it forward as the session's user, and the host only makes the empty
//   directories its mounts need, renames it into a thread's place and removes
//   it, as the runners' user.
// - It reaches a container only through a thread's start or a spare's bind,
//   in `dirs` (workspace.ts), after the thread's record was written and before
//   anything is mounted: never a spare's, never in two threads. A take, a make
//   and a sweep of one person's standby run one at a time (`serial`), and a
//   take forgets it before it renames, so a second start finds none.
// - Worktree operations hold their clones' locks (clones.ts `holding`): a
//   make holds them; a take renames directories and touches no clone.
// - Nothing depends on it: a start that finds none, one whose repositories
//   differ (`stale`), or a take that failed (`failed`, the half moved back)
//   prepares its workspace as before. What is on disk without being known to
//   this process (a host that restarted) is never taken, and is removed.
// - One not taken is moved forward by the next refresh (only when origin moved,
//   and only if nothing changed in it), and removed by housekeeping after
//   STANDBY_IDLE_MS without a refresh, or once the repositories differ.

import { lstatSync } from 'node:fs';
import path from 'node:path';
import { log } from '../../log.js';
import { errText, holding, isClone, serial, type StandbyMade } from '../../workspaces/clones.js';
import { loadDefinition, workspacesEnabled } from '../../workspaces/definition.js';
import { rows, type ScriptRunner } from '../../workspaces/script-runner.js';
import { CLONES, type Mounts, WORKSPACE } from './mounts.js';
import type { AsRunner } from './podman.js';
import type { Bind } from './podman-args.js';
import type { SandboxRecord } from './records.js';

/** Unused this long (no refresh asked for it), it is removed. */
export const STANDBY_IDLE_MS = 30 * 60_000;
/** Short, as a start that comes meanwhile waits for it (its lane, and its clones' locks), and must be done within the 40 s its message is held for. Checkouts take 1 to 3 s. */
const MAKE_TIMEOUT_MS = 15_000;
const DIR_TIMEOUT_MS = 10_000;
const REMOVE_TIMEOUT_MS = 60_000;

/** What a start's take came to (`fork.done` `standby`): taken, none there, there with other repositories, or the rename failed. */
export type StandbyTake = 'taken' | 'none' | 'stale' | 'failed';

/**
 * Moves the registries ($1 → $2), then the workspace ($3 → $4), each a rename into a place that is not there; the
 * registries back when the workspace could not be moved. $5, the standby's directory, is empty after.
 */
// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell script, its parameters expanded by sh
const TAKE = 'mkdir -p -- "${2%/*}" "${4%/*}" && mv -T -- "$1" "$2" && { mv -T -- "$3" "$4" || { mv -T -- "$2" "$1"; exit 1; }; } && { rmdir -- "$5" 2>/dev/null || :; }';

export interface StandbyDeps {
  as: AsRunner;
  mounts: Mounts;
  /** `sandboxScripts.helperScripts`. */
  helper(person: string, binds: Bind[]): ScriptRunner;
  now?: () => number;
  idleMs?: number;
}

/** A standby this process made: its repositories (sorted), each one's HEAD, and when a refresh last asked for it. */
interface Held {
  names: string[];
  heads: Map<string, string>;
  askedAt: number;
}

export type SandboxStandby = ReturnType<typeof sandboxStandby>;

const same = (a: string[], b: string[]) => [...a].sort().join('\n') === [...b].sort().join('\n');

export function sandboxStandby(d: StandbyDeps) {
  const { mounts: m } = d;
  const now = d.now ?? Date.now;
  const idleMs = d.idleMs ?? STANDBY_IDLE_MS;
  const held = new Map<string, Held>();
  const lane = (person: string) => `standby:${person}`;
  const exists = (p: string) => {
    try {
      return !!lstatSync(p, { throwIfNoEntry: false });
    } catch {
      return true; // not to be looked at: not known to be absent
    }
  };

  /** What a new thread of the person gets (workspace.ts `repos` of a record with none): the definition's, of those they have a clone of. */
  function wanted(person: string): { name: string; branch?: string }[] {
    if (!workspacesEnabled()) return [];
    return loadDefinition().repos.filter((r) => {
      if (r.unpublished) return false;
      try {
        return isClone(m.clone(person, r.name));
      } catch {
        return false;
      }
    });
  }

  /** Forget and remove the person's standby, whatever is there. Never rejects. */
  async function drop(person: string): Promise<boolean> {
    held.delete(person);
    const { root } = m.standby(person);
    if (!exists(root)) return false;
    await d.as.run(['/bin/rm', '-rf', '--', root], { timeoutMs: REMOVE_TIMEOUT_MS }).catch((e) => log.warn(`workspaces: the standby of ${person} not removed: ${errText(e)}`));
    return true;
  }

  /**
   * After a refresh fetched the person's clones: make the standby, or move the one there forward. `heads`: the commit each
   * fetched clone's origin/<base> is at now; a held standby whose repositories are all there is left as it is. Never rejects.
   */
  function make(person: string, heads: Map<string, string> = new Map()): Promise<StandbyMade> {
    return serial(lane(person), async (): Promise<StandbyMade> => {
      const t0 = now();
      const want = wanted(person);
      const names = want.map((r) => r.name);
      const h = held.get(person);
      if (!want.length) return (await drop(person), { result: 'none', ms: 0 });
      const kept = !!h && same(h.names, names);
      if (kept && names.every((n) => !heads.has(n) || heads.get(n) === h.heads.get(n))) {
        h.askedAt = now();
        return { result: 'current', ms: 0 };
      }
      if (!kept) await drop(person); // another list, or one from before this process
      const s = m.standby(person);
      try {
        await d.as.run(['/bin/mkdir', '-p', '--', s.workspace, ...names.map((n) => s.registry(n))], { timeoutMs: DIR_TIMEOUT_MS });
        const binds: Bind[] = [{ src: s.workspace, dst: WORKSPACE }, ...names.map((n) => ({ src: s.registry(n), dst: `${CLONES}/${n}/.git/worktrees` }))];
        const args = want.map((r) => (r.branch ? `${r.name}=${r.branch}` : r.name));
        const out = rows(await holding(names.map((n) => m.clone(person, n)), () => d.helper(person, binds).run('ws-standby.sh', [CLONES, WORKSPACE, ...args], { timeoutMs: MAKE_TIMEOUT_MS })));
        const made = new Map<string, string>();
        let moved = false;
        for (const n of names) {
          const [status, ...f] = out.get(n) ?? [];
          if (status !== 'ok') throw new Error(`${n}: ${status === 'failed' ? f[0] || 'failed' : 'no result'}`);
          const [, head, how] = f;
          made.set(n, head);
          if (how !== 'current') moved = true;
        }
        held.set(person, { names, heads: made, askedAt: now() });
        return { result: !kept ? 'made' : moved ? 'moved' : 'current', ms: now() - t0 };
      } catch (e) {
        log.warn(`workspaces: no standby for ${person}: ${errText(e)}`);
        await drop(person);
        return { result: 'failed', ms: now() - t0 };
      }
    });
  }

  /**
   * Make the person's standby the workspace of the thread `r` (its record written, nothing mounted yet), when it holds
   * exactly `names`: its directories renamed to the thread's workspace and registries, which must not be there. Never rejects.
   */
  function take(r: Pick<SandboxRecord, 'person' | 'key'>, names: string[]): Promise<StandbyTake> {
    return serial(lane(r.person), async (): Promise<StandbyTake> => {
      const h = held.get(r.person);
      if (!h || !names.length) return 'none';
      if (!same(h.names, names)) return (await drop(r.person), 'stale');
      const ws = m.workspace(r);
      const wt = path.dirname(m.registry(r, names[0]));
      if (exists(ws) || exists(wt)) return 'none'; // the thread has files: they are not replaced
      held.delete(r.person); // before the rename: no other start takes it, whatever comes of this one
      const s = m.standby(r.person);
      try {
        await d.as.run(['/bin/sh', '-c', TAKE, 'sh', s.registries, wt, s.workspace, ws, s.root], { timeoutMs: DIR_TIMEOUT_MS });
        return 'taken';
      } catch (e) {
        log.warn(`workspaces: the standby of ${r.person} not taken by ${r.key}: ${errText(e)}`);
        await drop(r.person);
        return 'failed';
      }
    });
  }

  /** Housekeeping: remove the standby unused for STANDBY_IDLE_MS, or whose repositories are not a new thread's now, or that this process does not know. Never rejects. */
  function sweep(person: string): Promise<boolean> {
    return serial(lane(person), async () => {
      const h = held.get(person);
      if (h && now() - h.askedAt < idleMs && same(h.names, wanted(person).map((r) => r.name))) return false;
      return drop(person);
    });
  }

  return { make, take, sweep, has: (person: string) => held.has(person) };
}
