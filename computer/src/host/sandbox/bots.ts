// A published bot's folder follows the list of repositories its sessions' frames bring (design 031, section 3.2): `follow`
// makes it so before the session starts.
//
// Invariants:
// - A clone goes when its repository leaves the list, or when its name now stands for another remote: before the list is
//   replaced. The names are written down first, and a pass that failed or was killed midway is finished by the next one,
//   whatever its list says: a clone half removed is never used, also when its repository is listed again.
// - No list older than one already seen is followed, also when that one failed midway: its start fails until a frame brings
//   the newer again. One older than the list in place starts its session on the list in place, once what was to be removed
//   is. A revision is one list.
// - A revision is the time its list was made. A list newer than any seen is refused when it is over AHEAD_MS ahead of this
//   host's clock: a wrong revision, which would keep out the lists after it, does so for AHEAD_MS at most, and for as long
//   again as this host's clock is ahead of the platform's. The clock is asked of no other list: a host whose clock is
//   behind goes on with the lists it has.
// - With no list to go by (the first, or a damaged file) no clone found is trusted: what it is a clone of is not known.
// - It works in a published bot's folder only, and asks that first: in a person's it would delete their clones.
// - What is in the clones' directory under a name no repository can have (`.cache`) is no clone: never mounted, and left.
// - With the clone go each thread's registry of it and its line in the thread's record: the next start does not mount it,
//   and the same repository listed again is a new clone, never one met by a worktree of the old.
// - What a thread already has in its workspace stays there, as files without their git (031: a file already copied is not
//   undone). A commit that was in the clone alone is gone with it.
// - Files a session wrote belong to its container's users: they are removed inside the runners' user's namespace, as
//   prune.ts does, and no git runs.
// - One pass per folder at a time, and each removal waits for the clone's own work (clones.ts `serial`, `fetchLane`).

import { readdirSync } from 'node:fs';
import path from 'node:path';
import { log } from '../../log.js';
import { isBotDir } from '../../../contracts/host/subject.js';
import type { WorkspaceRepo } from '../../protocol.js';
import { type BotList, botList, botRepos, saveBotList, saveSeenRevision, seenRevision } from '../../workspaces/bot-definition.js';
import { fetchLane, forgetClone, serial } from '../../workspaces/clones.js';
import { isRepoName } from '../../workspaces/definition.js';
import type { Mounts } from './mounts.js';
import type { AsRunner } from './podman.js';
import { unshareRmArgs } from './podman-args.js';
import type { Records } from './records.js';

const REMOVE_TIMEOUT_MS = 5 * 60_000;
/** How far the platform's clock may be ahead of this host's. */
const AHEAD_MS = 60_000;
/** ws-clone.sh's directory for a clone being made: no repository's name starts with a dot. */
const cloningDir = (name: string) => `.${name}.cloning`;
const CLONING = /^\.(.+)\.cloning$/;

export interface BotsDeps {
  as: AsRunner;
  records: Records;
  mounts: Mounts;
  /** Write the definition of these running containers again (host.ts). */
  definitionChanged(ids: string[]): void;
  running(id: string): boolean;
}

export function sandboxBots(d: BotsDeps) {
  const { mounts: m } = d;

  async function remove(dir: string, name: string) {
    const clone = m.clone(dir, name);
    const threads = d.records.all().filter((r) => r.person === dir);
    await serial(clone, () => fetchLane(clone, () =>
      d.as.podman(unshareRmArgs([clone, path.join(m.clones(dir), cloningDir(name)), ...threads.map((r) => m.registry(r, name))]), { timeoutMs: REMOVE_TIMEOUT_MS })));
    forgetClone(clone);
    for (const { id } of threads)
      await serial(`sandbox:${id}`, async () => {
        const r = d.records.get(id); // now: a checkout may have written it meanwhile
        if (!r?.repos?.[name]) return;
        const { [name]: _, ...repos } = r.repos;
        d.records.write({ ...r, repos });
      });
    log.info(`workspaces: ${name} is not ${dir}'s any more; its clone is removed`);
  }

  /** The names in the folder's clones directory, a clone being made by the name it will have. */
  function present(dir: string): string[] {
    try {
      const found = readdirSync(m.clones(dir), { withFileTypes: true }).filter((e) => e.isDirectory());
      return [...new Set(found.map((e) => CLONING.exec(e.name)?.[1] ?? e.name))].filter(isRepoName);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; // a new bot
      throw e;
    }
  }

  /**
   * `sent`: the frame's list, whole, and its revision. Rejects when they are not what a gateway may send, or a clone could not
   * be removed: the session must not start.
   */
  async function follow(dir: string, sent: { revision: unknown; repos: unknown }): Promise<void> {
    if (!isBotDir(dir)) throw new Error(`not a published bot's folder: ${dir}`);
    const { revision } = sent;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) throw new Error("a published bot's repositories without their revision");
    const brought = { repos: botRepos(sent.repos), revision };
    await serial(`bot:${dir}`, async () => {
      const known = botList(dir);
      const before: BotList = known ?? { repos: [], revision: -1, removing: [] };
      const last = known && (known.next ?? known); // the newest the file has
      const newest = seenRevision(dir, last?.revision);
      const now = Date.now();
      if (revision > newest && revision > now + AHEAD_MS) throw new Error(`revision ${revision} of a published bot's repositories is ahead of this host's clock (${now})`);
      const same = (a: WorkspaceRepo[], b: WorkspaceRepo[]) => JSON.stringify(a) === JSON.stringify(b);
      const overtaken = revision < newest;
      if (overtaken && before.revision < newest) throw new Error(`a newer list of the published bot's repositories is not in place yet: revision ${newest}; a frame brought ${revision}`);
      if (overtaken) log.warn(`workspaces: ${dir} stays on revision ${newest} of its list; a frame brought the older ${revision}`);
      if (last?.revision === revision && !same(last.repos, brought.repos)) throw new Error(`two lists of a published bot's repositories are both revision ${revision}`);
      saveSeenRevision(dir, Math.max(newest, revision));
      const to = overtaken ? { repos: before.repos, revision: before.revision } : brought;
      const remote = new Map(to.repos.map((r) => [r.name, r.remote]));
      const moved = before.repos.filter((r) => remote.get(r.name) !== r.remote).map((r) => r.name);
      const found = present(dir).filter((name) => !known || !remote.has(name));
      const removing = [...new Set([...before.removing, ...moved, ...found])];
      const newer = to.revision > before.revision;
      if (removing.length) saveBotList(dir, { ...before, ...(newer && { next: to }), removing });
      const failed = (await Promise.allSettled(removing.map((name) => remove(dir, name)))).find((x) => x.status === 'rejected');
      if (failed) throw failed.reason;
      if (removing.length || newer) saveBotList(dir, { ...to, removing: [] });
      if (removing.length || (newer && (before.revision < 0 || !same(before.repos, to.repos)))) d.definitionChanged(d.records.all().filter((r) => r.person === dir && d.running(r.id)).map((r) => r.id));
    });
  }

  return { follow };
}
