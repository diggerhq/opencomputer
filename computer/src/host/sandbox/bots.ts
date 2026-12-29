// A published bot's folder follows the list of repositories its sessions' frames bring (design 031, section 3.2): `follow`
// makes it so before the session starts.
//
// Invariants:
// - A clone goes when its repository leaves the list, or when its name now stands for another remote: before the list is
//   replaced, so a pass that failed or was killed midway is made again, and no start goes on over an old clone.
// - With the clone go each thread's registry of it and its line in the thread's record: the next start does not mount it,
//   and the same repository listed again is a new clone, never one met by a worktree of the old.
// - What a thread already has in its workspace stays there, as files without their git (031: a file already copied is not
//   undone). A commit that was in the clone alone is gone with it.
// - Files a session wrote belong to its container's users: they are removed inside the runners' user's namespace, as
//   prune.ts does, and no git runs.
// - One pass per folder at a time, and each removal waits for the clone's own work (clones.ts `serial`, `fetchLane`).

import { readdirSync } from 'node:fs';
import { log } from '../../log.js';
import { botList, botRepos, saveBotList } from '../../workspaces/bot-definition.js';
import { fetchLane, forgetClone, serial } from '../../workspaces/clones.js';
import type { Mounts } from './mounts.js';
import type { AsRunner } from './podman.js';
import { unshareRmArgs } from './podman-args.js';
import type { Records } from './records.js';

const REMOVE_TIMEOUT_MS = 5 * 60_000;
/** ws-clone.sh's directory for a clone being made. */
const CLONING = '.cloning';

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
      d.as.podman(unshareRmArgs([clone, `${clone}${CLONING}`, ...threads.map((r) => m.registry(r, name))]), { timeoutMs: REMOVE_TIMEOUT_MS })));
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
      return [...new Set(found.map((e) => (e.name.endsWith(CLONING) ? e.name.slice(0, -CLONING.length) : e.name)))];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; // a new bot
      throw e;
    }
  }

  /** `sent`: the frame's list, whole. Rejects when it is not one a gateway may send, or a clone could not be removed: the session must not start. */
  const follow = (dir: string, sent: unknown): Promise<void> =>
    serial(`bot:${dir}`, async () => {
      const repos = botRepos(sent);
      const before = botList(dir);
      const remote = new Map(repos.map((r) => [r.name, r.remote]));
      const moved = (before ?? []).filter((r) => remote.get(r.name) !== r.remote).map((r) => r.name);
      const stray = present(dir).filter((name) => !remote.has(name));
      await Promise.all([...new Set([...moved, ...stray])].map((name) => remove(dir, name)));
      if (before && JSON.stringify(before) === JSON.stringify(repos)) return;
      saveBotList(dir, repos);
      d.definitionChanged(d.records.all().filter((r) => r.person === dir && d.running(r.id)).map((r) => r.id));
    });

  return { follow };
}
