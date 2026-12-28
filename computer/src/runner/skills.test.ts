import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureSkills } from './skills.js';

const scratch = () => mkdtemp(path.join(tmpdir(), 'calvin-skills-'));

describe('ensureSkills', () => {
  it('removes a skill it wrote before that is no longer shipped, and leaves others alone', async () => {
    const cwd = await scratch();
    const source = await scratch();
    await writeFile(path.join(source, 'old.md'), '---\nname: old\ndescription: "x"\n---\n');
    expect(ensureSkills(cwd, source)).toEqual(['old']);
    await mkdir(path.join(cwd, '.claude', 'skills', 'theirs'), { recursive: true });
    await writeFile(path.join(source, 'new.md'), '---\nname: new\ndescription: "y"\n---\n');
    const { unlink } = await import('node:fs/promises');
    await unlink(path.join(source, 'old.md'));
    expect(ensureSkills(cwd, source)).toEqual(['new']);
    expect(existsSync(path.join(cwd, '.claude', 'skills', 'old'))).toBe(false);
    expect(existsSync(path.join(cwd, '.claude', 'skills', 'theirs'))).toBe(true);
  });
});
