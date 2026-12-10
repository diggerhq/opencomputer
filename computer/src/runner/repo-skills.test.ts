import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { linkRepoSkills } from './repo-skills.js';

const scratch = () => mkdtemp(path.join(tmpdir(), 'calvin-repo-skills-'));
async function skill(cwd: string, repo: string, src: string, name: string, body = 'x') {
  await mkdir(path.join(cwd, repo, src, name), { recursive: true });
  await writeFile(path.join(cwd, repo, src, name, 'SKILL.md'), `---\nname: ${name}\ndescription: "${body}"\n---\n`);
}

describe('linkRepoSkills', () => {
  it('links every repository skill as <repo>--<name>, relative, with the same name in two repositories kept apart', async () => {
    const cwd = await scratch();
    await skill(cwd, 'api', '.claude/skills', 'test');
    await skill(cwd, 'api', '.agents/skills', 'release');
    await skill(cwd, 'web', '.claude/skills', 'test');
    await mkdir(path.join(cwd, 'web', '.claude', 'skills', 'no-skill-md'), { recursive: true });
    expect(linkRepoSkills(cwd)).toEqual(['api--test', 'api--release', 'web--test']);
    const root = path.join(cwd, '.claude', 'skills');
    expect(await readlink(path.join(root, 'api--test'))).toBe('../../api/.claude/skills/test');
    expect(await readFile(path.join(root, 'web--test', 'SKILL.md'), 'utf8')).toContain('name: test');
  });

  it('prefers .claude/skills over .agents/skills for one name', async () => {
    const cwd = await scratch();
    await skill(cwd, 'api', '.agents/skills', 'test', 'agents');
    await skill(cwd, 'api', '.claude/skills', 'test', 'claude');
    linkRepoSkills(cwd);
    expect(await readFile(path.join(cwd, '.claude', 'skills', 'api--test', 'SKILL.md'), 'utf8')).toContain('claude');
  });

  it('removes its links whose skill is gone, and never touches a folder it did not make', async () => {
    const cwd = await scratch();
    await skill(cwd, 'api', '.claude/skills', 'old');
    await skill(cwd, 'api', '.claude/skills', 'taken');
    await mkdir(path.join(cwd, '.claude', 'skills', 'api--taken'), { recursive: true });
    expect(linkRepoSkills(cwd)).toEqual(['api--old']);
    await rm(path.join(cwd, 'api', '.claude', 'skills', 'old'), { recursive: true });
    expect(linkRepoSkills(cwd)).toEqual([]);
    expect(existsSync(path.join(cwd, '.claude', 'skills', 'api--old'))).toBe(false);
    expect(existsSync(path.join(cwd, '.claude', 'skills', 'api--taken'))).toBe(true);
  });

  it('picks up a repository added later, and a session without repositories links nothing', async () => {
    const cwd = await scratch();
    expect(linkRepoSkills(cwd)).toEqual([]);
    await skill(cwd, 'late', '.claude/skills', 'one');
    expect(linkRepoSkills(cwd)).toEqual(['late--one']);
  });
});
