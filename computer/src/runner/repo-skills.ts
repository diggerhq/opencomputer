// Skills a session's repositories commit (work 167): every
// `<repo>/.claude/skills/<name>/` and `<repo>/.agents/skills/<name>/` holding
// a SKILL.md, linked into the session directory's .claude/skills/ as
// `<repo>--<name>`. Claude Code only scans .claude/skills/ under its cwd, the
// fork root, so a repository's own skills are otherwise never listed.
//
// Invariants: links are relative symlinks, so an edit through one lands in the
// repository; Claude Code names a skill after its folder, so the prefix keeps
// same-named skills of two repositories apart. `.claude/skills` wins over
// `.agents/skills` for one name. Only entries this file made (its manifest)
// are ever removed, and an existing folder of that name is never replaced.
// Runs at harness start and after checkout_repo; Claude Code picks up a link
// added mid-session on its next turn (verified 2.1.322, work 167).

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';

/** Under `.claude/skills/`: the links this file made, so ones whose skill is gone are removed. */
export const REPO_MANIFEST = '.calvin-repo-skills';
const SOURCES = [path.join('.claude', 'skills'), path.join('.agents', 'skills')];

/** Link every repository skill under `cwd` into `cwd/.claude/skills/`; returns the linked names. Never throws. */
export function linkRepoSkills(cwd: string): string[] {
  const root = path.join(cwd, '.claude', 'skills');
  try {
    const want = repoSkills(cwd);
    mkdirSync(root, { recursive: true });
    for (const stale of made(root).filter((n) => !want.has(n))) rmSync(path.join(root, stale), { force: true });
    const linked: string[] = [];
    for (const [name, target] of want) {
      const at = path.join(root, name);
      if (isLink(at)) rmSync(at, { force: true });
      else if (existsSync(at)) continue; // a real folder of that name is someone else's
      symlinkSync(path.relative(root, target), at, 'dir');
      linked.push(name);
    }
    writeFileSync(path.join(root, REPO_MANIFEST), linked.map((n) => `${n}\n`).join(''));
    return linked;
  } catch (e) {
    log.warn(`repo skills: ${(e as Error).message}`);
    return [];
  }
}

/** `<repo>--<name>` → absolute skill folder, for every repository directory directly under `cwd`. */
export function repoSkills(cwd: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const repo of dirs(cwd)) {
    if (repo.startsWith('.')) continue;
    for (const src of SOURCES) {
      const base = path.join(cwd, repo, src);
      for (const skill of dirs(base)) {
        const name = `${repo}--${skill}`;
        if (!out.has(name) && existsSync(path.join(base, skill, 'SKILL.md'))) out.set(name, path.join(base, skill));
      }
    }
  }
  return out;
}

function dirs(at: string): string[] {
  try {
    return readdirSync(at, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function made(root: string): string[] {
  try {
    return readFileSync(path.join(root, REPO_MANIFEST), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function isLink(at: string): boolean {
  try {
    return lstatSync(at).isSymbolicLink();
  } catch {
    return false;
  }
}
