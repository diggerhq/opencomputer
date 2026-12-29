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
// - Replacing the list is host/sandbox/bots.ts's, which first takes away the clones that are no longer on it.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isBotDir } from '../../contracts/host/subject.js';
import { HOST_DATA, type WorkspaceRepo } from '../protocol.js';
import { type Definition, definitionFile, loadDefinition, resolveDefinition, validateDefinition } from './definition.js';

const listFile = (dir: string) => path.join(HOST_DATA, 'state', 'bots', `${dir}.json`);

/** As many as one GitHub token can name. */
const MAX_REPOS = 500;

/** The repositories the platform names for a bot, as its list keeps them. Throws on one a gateway may not send, and on too many. */
export function botRepos(sent: unknown): WorkspaceRepo[] {
  const { repos } = validateDefinition({ repos: sent }, true);
  if (repos.length > MAX_REPOS) throw new Error(`a published bot with ${repos.length} repositories; at most ${MAX_REPOS}`);
  return repos.map(({ name, remote, branch }) => ({ name, remote, ...(branch && { branch }), clone: 'lazy' }));
}

/** The list a bot's folder follows now; undefined before the first. */
export function botList(dir: string): WorkspaceRepo[] | undefined {
  const file = listFile(dir);
  return existsSync(file) ? botRepos(JSON.parse(readFileSync(file, 'utf8')).repos) : undefined;
}

export function saveBotList(dir: string, repos: WorkspaceRepo[]): void {
  if (!isBotDir(dir)) throw new Error(`not a published bot's folder: ${dir}`);
  const file = listFile(dir);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ repos }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** The definition the folder's clones and worktrees follow. Read at every use, as `loadDefinition`. */
export const definitionOf = ({ dir }: { dir: string }): Definition =>
  isBotDir(dir) ? resolveDefinition({ repos: botList(dir) ?? [] }, HOST_DATA, dir) : loadDefinition();

/** What a container's `definition.json` says: its folder's definition. No folder, no text: a spare is nobody's until it is bound (host/sandbox/spares.ts). */
export function definitionText(dir?: string): string | undefined {
  if (dir === undefined) return;
  if (isBotDir(dir)) return `${JSON.stringify({ repos: botList(dir) ?? [] }, null, 2)}\n`;
  const file = definitionFile();
  return file && readFileSync(file, 'utf8');
}
