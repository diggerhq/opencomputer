import { describe, expect, it } from 'vitest';
import { resumable } from './resume.js';

describe('resumable', () => {
  it('drops an id with no transcript: a new conversation, not a harness that exits at every message', async () => {
    expect(await resumable('codex-thread', '/workspace', async () => undefined)).toBeUndefined();
  });

  it('keeps the id when the lookup fails: a conversation is not dropped on a doubt', async () => {
    expect(await resumable('sdk-1', '/workspace', async () => Promise.reject(new Error('EACCES')))).toBe('sdk-1');
  });
});
