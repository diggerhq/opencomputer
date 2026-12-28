import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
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
});
