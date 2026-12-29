// Whose definition: a person's clones follow the organization's (definition.ts), a published bot's the repositories the
// platform names for it and nothing else (design 031, section 3.2). The one place that tells the two apart, for everything
// that works in somebody's folder.
//
// Invariants:
// - A bot's list is the host's own file, <SP_DATA>/state/bots/<folder>.json: no session can write there, and it outlives
//   the host. With none, a bot has no repository; never the organization's.
// - It holds each repository's name, remote and branch, and nothing else a frame may say: no role, so nothing tells a bot of
//   the organization's memory or knowledge repository, which are for people's threads to write.
// - Each is cloned when a session checks it out (`lazy`), never ahead. A checkout finds its repository in this list or fails.
// - The file says which revision its list is and, while clones are still to be removed, their names (`removing`) and the
//   newer list that waits for it (`next`). A name in `removing` is in nobody's definition: its clone may be half gone.
// - Both files are replaced whole, on the disk before anything acts on them. A list that says none all the same (damaged) is
//   as none: the bot has no repository until a frame brings its list again.
// - The newest revision a frame brought is also in a file of its own (`<folder>.seen`), written first: a damaged list does
//   not let an older one in. The newer of the two files counts. With no list and no telling which was the newest, none is
//   followed until someone removes the file the error names.
// - Replacing the list is host/sandbox/bots.ts's, which first takes away the clones that are no longer on it.

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isBotDir } from '../../contracts/host/subject.js';
import { log } from '../log.js';
import { HOST_DATA, type WorkspaceRepo } from '../protocol.js';
import { type Definition, definitionFile, isRepoName, loadDefinition, resolveDefinition, validateDefinition } from './definition.js';

const listFile = (dir: string) => path.join(HOST_DATA, 'state', 'bots', `${dir}.json`);
const seenFile = (dir: string) => path.join(HOST_DATA, 'state', 'bots', `${dir}.seen`);

/** As many as one GitHub token can name. */
const MAX_REPOS = 500;

/** The repositories the platform names for a bot, as its list keeps them: by name, as the order they are sent in says nothing. Throws on one a gateway may not send, and on too many. */
export function botRepos(sent: unknown): WorkspaceRepo[] {
  const { repos } = validateDefinition({ repos: sent }, true);
  if (repos.length > MAX_REPOS) throw new Error(`a published bot with ${repos.length} repositories; at most ${MAX_REPOS}`);
  return repos
    .map(({ name, remote, branch }): WorkspaceRepo => ({ name, remote, ...(branch && { branch }), clone: 'lazy' }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export interface BotList {
  repos: WorkspaceRepo[];
  /** The frame's revision of `repos`; -1 before the first list is in place. */
  revision: number;
  /** The newest list a frame brought, while clones must go before it is in place: no older list is followed. */
  next?: { repos: WorkspaceRepo[]; revision: number };
  /** The repositories whose clones are being removed: finished before anything of that name is used again. */
  removing: string[];
}

/** A file's text; undefined when there is none. */
function textOf(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}

/** The list a bot's folder follows now; undefined before the first, and when the file is damaged. */
export function botList(dir: string): BotList | undefined {
  const text = textOf(listFile(dir));
  if (text === undefined) return;
  try {
    const { repos, revision, next, removing = [] } = JSON.parse(text); // the release before wrote no `removing`
    if (![revision, next?.revision ?? 0].every(Number.isSafeInteger) || !removing.every(isRepoName)) throw new Error('not a list');
    return { repos: botRepos(repos), revision, ...(next && { next: { repos: botRepos(next.repos), revision: next.revision } }), removing };
  } catch (e) {
    log.warn(`workspaces: the list of ${dir} is damaged, so it has no repository until a frame brings it again: ${String(e)}`);
  }
}

/**
 * The newest revision a frame brought; -1 before the first. `listed`: the newest in the list's own file, undefined when
 * `botList` has none. Throws when it is not known.
 */
export function seenRevision(dir: string, listed?: number): number {
  const file = seenFile(dir);
  const text = textOf(file);
  if (text === undefined) {
    if (listed !== undefined) return listed; // the release before wrote no such file
    if (textOf(listFile(dir)) === undefined) return -1;
    throw new Error(`the list ${listFile(dir)} is damaged, and there is no ${file} to say which was the newest: remove the list to begin again`);
  }
  const seen = /^\d+\n$/.test(text) ? Number(text) : Number.NaN;
  if (Number.isSafeInteger(seen)) return Math.max(seen, listed ?? -1);
  if (listed === undefined) throw new Error(`${file} holds no revision, and there is no list to say which was the newest: remove it to begin again`);
  log.warn(`workspaces: ${file} holds no revision; the list's own, ${listed}, is taken`);
  return listed;
}

export function saveSeenRevision(dir: string, revision: number): void {
  const text = `${revision}\n`;
  if (textOf(seenFile(dir)) !== text) replace(dir, seenFile(dir), text);
}

export const saveBotList = (dir: string, list: BotList): void => replace(dir, listFile(dir), `${JSON.stringify(list, null, 2)}\n`);

/** `file`, one of the two of this folder, whole and on the disk. */
function replace(dir: string, file: string, text: string): void {
  if (!isBotDir(dir)) throw new Error(`not a published bot's folder: ${dir}`);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flush: true });
  renameSync(tmp, file);
  const parent = openSync(path.dirname(file), 'r'); // the rename itself
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

/** The repositories a bot's folder may use now. */
function usable(dir: string): WorkspaceRepo[] {
  const list = botList(dir);
  return list?.repos.filter((r) => !list.removing.includes(r.name)) ?? [];
}

/** Whether `repo`, read from the folder's definition before, is still what its name stands for. Only a bot's can be taken away. */
export const stillNamed = (dir: string, repo: Pick<WorkspaceRepo, 'name' | 'remote'>): boolean =>
  !isBotDir(dir) || usable(dir).some((r) => r.name === repo.name && r.remote === repo.remote);

/** The definition the folder's clones and worktrees follow. Read at every use, as `loadDefinition`. */
export const definitionOf = ({ dir }: { dir: string }): Definition =>
  isBotDir(dir) ? resolveDefinition({ repos: usable(dir) }, HOST_DATA, dir) : loadDefinition();

/** What a container's `definition.json` says: its folder's definition. No folder, no text: a spare is nobody's until it is bound (host/sandbox/spares.ts). */
export function definitionText(dir?: string): string | undefined {
  if (dir === undefined) return;
  if (isBotDir(dir)) return `${JSON.stringify({ repos: usable(dir) }, null, 2)}\n`;
  const file = definitionFile();
  return file && readFileSync(file, 'utf8');
}
