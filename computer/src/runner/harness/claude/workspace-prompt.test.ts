import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { INDEX_HEADING } from '../../../workspaces/repo-index.js';
import { workspacePrompt } from './workspace-prompt.js';

const AGENTS = `# Your organization's computer\n\nSay who asked in pull request bodies.\n\n${INDEX_HEADING}\n\n| Repository | Here | About |\n|---|---|---|\n| \`alpha\` | yes | x |\n`;

function folder(files: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ws-prompt-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
}

describe('workspacePrompt', () => {
  it('names nothing of the session, so two forks of one workspace get the same text', () => {
    const a = workspacePrompt(folder({ 'AGENTS.md': AGENTS, '.fork.json': '{"key":"a"}' }))!;
    const b = workspacePrompt(folder({ 'AGENTS.md': AGENTS, '.fork.json': '{"key":"b"}' }))!;
    expect(a.append).toBe(b.append);
    expect(a.subagent).toBe(b.subagent);
  });
});
