import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getSessionInfo, getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { beforeEach, describe, expect, it } from 'vitest';
import { FORKED, forked } from './resume.js';

const ID = '11111111-1111-4111-8111-111111111111';
const CWD = '/workspace';
let project: string;
beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = mkdtempSync(path.join(tmpdir(), 'claude-'));
  project = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-workspace');
  mkdirSync(project, { recursive: true });
});
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Line = ['user' | 'assistant', string, string?];
/** A transcript as Claude Code writes one: each line under the one before. */
const write = (lines: Line[]) =>
  writeFileSync(
    path.join(project, `${ID}.jsonl`),
    lines
      .map(([type, text, stop_reason], i) =>
        JSON.stringify({ type, uuid: uuid(i + 1), parentUuid: i ? uuid(i) : null, sessionId: ID, cwd: CWD, isSidechain: false, timestamp: new Date(i * 1000).toISOString(), version: '2.1.0', userType: 'external',
          message: type === 'user' ? { role: 'user', content: text } : { role: 'assistant', id: `msg_${i}`, model: 'm', type: 'message', content: [{ type: 'text', text }], stop_reason } }) + '\n')
      .join(''),
  );
const texts = async (id: string) => (await getSessionMessages(id, { dir: CWD })).map((m) => {
  const c = (m.message as { content: string | { text: string }[] }).content;
  return typeof c === 'string' ? c : c[0].text;
});

describe('forked', () => {
  it('has an id of its own and ends at the last finished turn; the source is as it was', async () => {
    write([['user', 'one'], ['assistant', 'done one', 'end_turn'], ['user', 'two'], ['assistant', 'looking', 'tool_use']]);
    const id = (await forked(ID, CWD))!;
    expect(id).not.toBe(ID);
    expect(await texts(id)).toEqual(['one', 'done one']);
    expect(await texts(ID)).toHaveLength(4);
    const last = (await getSessionMessages(id, { dir: CWD })).at(-1)!;
    expect((await getSessionInfo(id, { dir: CWD }))?.tag).toBe(FORKED + last.uuid);
  });

  it('counts a turn the person stopped as finished', async () => {
    write([['user', 'one'], ['assistant', 'done one', 'end_turn'], ['user', 'two'], ['assistant', 'looking', 'tool_use'], ['user', '[Request interrupted by user]']]);
    expect(await texts((await forked(ID, CWD))!)).toHaveLength(5);
  });

  it('has all there is while the first turn still runs', async () => {
    write([['user', 'one'], ['assistant', 'looking', 'tool_use']]);
    expect(await texts((await forked(ID, CWD))!)).toEqual(['one', 'looking']);
  });

  it('is a new conversation when there is no transcript', async () => {
    expect(await forked(ID, CWD)).toBeUndefined();
  });
});
