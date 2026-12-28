// The platform does not know where a session works until the machine says so (work 211, S4): the contract's
// helpers then show every path whole and name no folder, instead of guessing one.

import { describe, expect, it } from 'vitest';
import { previewFor } from '../../../contracts/slack/ask-prompts.js';
import { contextBar } from '../../../contracts/slack/context-bar.js';
import { bashDetails, toolTitle } from '../../../contracts/slack/tool-titles.js';

describe('a working directory that is not known', () => {
  it('paths and commands are shown whole', () => {
    expect(toolTitle('Read', { file_path: '/workspace/a/b.ts' }, undefined)).toBe('Read(/workspace/a/b.ts)');
    expect(toolTitle('Read', { file_path: '/workspace/a/b.ts' }, '/workspace')).toBe('Read(a/b.ts)');
    expect(toolTitle('Bash', { command: 'cat /workspace/a/b.ts' }, undefined)).toBe('Bash(cat /workspace/a/b.ts)');
    expect(bashDetails({ description: 'Show it', command: 'cat /workspace/a/b.ts' }, undefined)).toBe('$ cat /workspace/a/b.ts');
    expect(bashDetails({ description: 'Show it', command: 'cat /workspace/a/b.ts' }, '/workspace')).toBe('$ cat a/b.ts');
    expect(previewFor('Write', { file_path: '/workspace/a/b.ts', content: 'x' }, undefined)).toMatch(/^`\/workspace\/a\/b\.ts`\n/);
    expect(previewFor('Write', { file_path: 'a/b.ts', content: 'x' }, undefined)).toMatch(/^`a\/b\.ts`\n/);
  });

  it('the footer names no folder', () => {
    const bar = contextBar({ model: 'claude-opus-5-6', mode: 'default', costUsd: 0, ctxTokens: 0 });
    expect(bar.map((i) => i.key)).not.toContain('cwd');
    expect(contextBar({ cwd: '/workspace/app', mode: 'default', costUsd: 0, ctxTokens: 0 })[0]).toEqual({ key: 'cwd', label: 'app', icon: 'folder' });
  });
});
