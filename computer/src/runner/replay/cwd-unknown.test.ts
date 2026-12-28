// The platform does not know where a session works until the machine says so (work 211, S4): the contract's
// helpers then show every path whole and name no folder, instead of guessing one.

import { describe, expect, it } from 'vitest';
import { previewFor } from '../../../contracts/slack/ask-prompts.js';
import { contextBar } from '../../../contracts/slack/context-bar.js';
import { read, reader } from '../../../contracts/slack/journal-records.js';
import { fold, step } from '../../../contracts/slack/thread-fold.js';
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

  it('a turn says where the session works, and the fold shows paths from there', () => {
    const f = fold({ session: { mode: 'default' } });
    const r = reader();
    expect(read(r, { type: 'turn.started', turnId: 't1', data: {} })).toEqual([]);
    expect(read(r, { type: 'turn.started', turnId: 't1', data: { cwd: 'relative' } })).toEqual([]);
    const said = read(r, { type: 'turn.started', turnId: 't1', data: { cwd: '/home/me/app' } });
    expect(said).toEqual([{ type: 'where', cwd: '/home/me/app' }]);
    expect(step(f, { at: 1, ...said[0]! }).calls).toEqual([]);
    expect(f.session).toEqual({ mode: 'default', cwd: '/home/me/app' });
    // A turn recorded before the fact leaves what is known as it is.
    for (const i of read(r, { type: 'turn.started', turnId: 't2', data: {} })) step(f, { at: 2, ...i });
    expect(f.session.cwd).toBe('/home/me/app');
  });

  it('the footer names no folder', () => {
    const bar = contextBar({ model: 'claude-opus-5-6', mode: 'default', costUsd: 0, ctxTokens: 0 });
    expect(bar.map((i) => i.key)).not.toContain('cwd');
    expect(contextBar({ cwd: '/workspace/app', mode: 'default', costUsd: 0, ctxTokens: 0 })[0]).toEqual({ key: 'cwd', label: 'app', icon: 'folder' });
  });
});
