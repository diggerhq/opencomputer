// A fork of a thread (work 196): before its container is made, the new thread
// gets what its source has: the conversation, and of every repository the
// commits and what is not committed. bin/ws-fork.sh does it in a helper
// container; the worktrees come after, as any thread's (workspace.ts).
//
// Invariants:
// - The source is the same person's: it is looked up by the new thread's
//   `person`, so no spec can name another's.
// - The source is only read, and may be at work. It is not pruned meanwhile:
//   the copy has its turn (thread-lock.ts). A fork is made after its source, so
//   two threads never wait for each other's.
// - All or nothing, and never a reason not to start: on any failure the record
//   comes back without `fork`, and the thread starts as a new one.
// - What the conversation names by path is at the same path in the fork: the
//   transcript's own files, and the attachments, which stay under the source's
//   key. Codex's home is named by the session, so it moves to the fork's.

import path from 'node:path';
import { attachmentsDir } from '../../attachment-path.js';
import { codexHome, codexRoot } from '../../codex-home.js';
import { log } from '../../log.js';
import type { ForkFrom } from '../../protocol.js';
import type { RunRoot } from '../../ipc.js';
import { errText, safeKey } from '../../workspaces/clones.js';
import { rows, type ScriptRunner } from '../../workspaces/script-runner.js';
import { CLONES, type Mounts, WORKSPACE } from './mounts.js';
import type { AsRunner } from './podman.js';
import { type Bind, homeArgs, volumeName } from './podman-args.js';
import type { Records, SandboxRecord } from './records.js';
import type { ThreadLocks } from './thread-lock.js';

const FORK_TIMEOUT_MS = 60_000;
const VOLUME_TIMEOUT_MS = 10_000;
/** The new home is mounted where its container has it: Podman fills a volume from the image at its first mount, by that path. */
const HOME = '/home/agent';
const SOURCE_HOME = '/source-home';

export interface ThreadForksDeps {
  as: AsRunner;
  records: Records;
  locks: ThreadLocks;
  mounts: Mounts;
  /** `sandboxScripts.helperScripts`. */
  helper(person: string, binds: Bind[]): ScriptRunner;
  /** `sandboxWorkspaces.dirs`. */
  dirs(r: SandboxRecord, names: string[]): Promise<void>;
  runRoot(id: string): RunRoot;
}

/** What is copied from one home to the other, as ws-fork.sh reads it: `<path>\t<new path>` below the home. */
export function homePaths(from: ForkFrom, key: string): string {
  const pairs: [string, string][] = [];
  const same = (p: string) => pairs.push([p, p]);
  if (from.harness === 'codex') pairs.push([path.join(codexHome(codexRoot(''), from.key), 'sessions'), path.join(codexHome(codexRoot(''), key), 'sessions')]);
  else {
    const transcript = `.claude/projects/${WORKSPACE.replace(/[^a-zA-Z0-9]/g, '-')}/${from.sdkSessionId}`;
    same(`${transcript}.jsonl`);
    same(transcript); // its subagents' transcripts and long tool results
  }
  same(attachmentsDir(from.key, ''));
  return pairs.map((p) => `${p.join('\t')}\n`).join('');
}

export function threadForks(d: ThreadForksDeps) {
  async function copy(record: SandboxRecord, from: ForkFrom, source: SandboxRecord): Promise<SandboxRecord> {
    const { person, id, key } = record;
    const t0 = Date.now();
    const repos = Object.keys(source.repos ?? {});
    await d.dirs(source, repos);
    await d.as.podman(homeArgs(id, d.runRoot(id)), { timeoutMs: VOLUME_TIMEOUT_MS, repeatable: true });
    const binds: Bind[] = [
      { src: d.mounts.workspace(source), dst: WORKSPACE, ro: true },
      ...repos.map((name) => ({ src: d.mounts.registry(source, name), dst: `${CLONES}/${name}/.git/worktrees`, ro: true })),
      { src: volumeName(source.id), dst: SOURCE_HOME, ro: true },
      { src: volumeName(id), dst: HOME },
    ];
    const out = rows(await d.helper(person, binds).run('ws-fork.sh', [CLONES, WORKSPACE, `sp/${safeKey(key)}`, SOURCE_HOME, HOME, ...repos], { stdin: homePaths(from, key), timeoutMs: FORK_TIMEOUT_MS }));
    const why = [...out].filter(([, [status]]) => status !== 'ok').map(([name, [, m]]) => `${name}: ${m}`);
    if (why.length || !out.has('.home')) throw new Error(why.join('; ') || 'ws-fork.sh did not finish');
    const copied = repos.filter((name) => (out.get(name)?.[1] ?? '-') !== '-');
    const forked = { ...record, fork: { repos: copied } };
    d.records.write(forked);
    log.info(`fork: ${key} (${person}) from ${from.key} in ${Date.now() - t0} ms: ${copied.length} repos, ${copied.filter((name) => out.get(name)?.[2] === '1').length} with uncommitted changes`);
    return forked;
  }

  /** Copy into the new thread of `record` what its source has. The record, with `fork` when it was copied. Never rejects. */
  return async function fork(record: SandboxRecord, from: ForkFrom): Promise<SandboxRecord> {
    const { person, key } = record;
    try {
      if (from.key === key || !/^[A-Za-z0-9-]+$/.test(from.sdkSessionId)) throw new Error('not a thread to fork');
      return await d.locks.run(person, from.key, async () => {
        const source = d.records.find(person, from.key);
        if (!source) throw new Error('its source has no sandbox on this machine');
        return copy(record, from, source);
      });
    } catch (e) {
      log.warn(`fork: ${key} (${person}) starts without what ${from.key} has: ${errText(e)}`);
      return record;
    }
  };
}
