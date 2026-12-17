import { describe, expect, it } from 'vitest';
import type { RepoDef } from './definition.js';
import { MEMORY_HEADING, memorySection } from './memory.js';

const repo = (name: string, extra: Partial<RepoDef> = {}): RepoDef => ({ name, remote: `https://acme.code.storage/${name}.git`, ...extra });

describe('memorySection', () => {
  it('is omitted without a published memory repository checked out', () => {
    expect(memorySection([repo('api')], new Set(['api']))).toBeUndefined();
    expect(memorySection([repo('memory', { role: 'memory' })], new Set())).toBeUndefined();
    expect(memorySection([repo('memory', { role: 'memory', unpublished: true })], new Set(['memory']))).toBeUndefined();
  });

  it('says to read MEMORY.md first, what belongs, the entry format and how to push', () => {
    const md = memorySection([repo('api'), repo('opencomputer-memory', { role: 'memory', branch: 'main' })], new Set(['api', 'opencomputer-memory']))!;
    expect(md.startsWith(`${MEMORY_HEADING}\n`)).toBe(true);
    expect(md).toContain('Read `opencomputer-memory/MEMORY.md` before your first reply');
    expect(md).toContain('[source: <$SP_SESSION_ID');
    expect(md).toContain('`[[path/to/file.md]]`');
    expect(md).toContain('never secrets');
    expect(md).toContain('`people/<name>.md`');
    expect(md).toContain('git push origin HEAD:main');
    expect(md).not.toContain('`api`');
  });
});
