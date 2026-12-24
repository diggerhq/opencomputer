import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { deliver, SIDE_BY_SIDE_BYTES, slackClause } from './send-file-deliver.js';

const never = () => new Promise<string>(() => {});
const later = (ms: number, v: string | Error) => new Promise<string>((ok, no) => setTimeout(() => (v instanceof Error ? no(v) : ok(v)), ms));

describe('deliver', () => {
  it('up to 16 MB, both start together and the answer waits for the primary alone', async () => {
    const started: string[] = [];
    const d = await deliver(
      [
        { name: 'Slack', run: () => (started.push('Slack'), later(5, 'shown')) },
        { name: 'App', run: () => (started.push('App'), never()) },
      ],
      SIDE_BY_SIDE_BYTES,
      '/nowhere/x',
      () => {},
    );
    expect(started).toEqual(['Slack', 'App']);
    expect(d.answer).toEqual({ ok: true, clauses: ['Slack: shown', 'App: uploading'] });
  });

  it('above 16 MB, the primary goes first, the answer waits for it at most the wait, and a later failure is told', async () => {
    const started: string[] = [];
    const late = vi.fn();
    const d = await deliver(
      [
        { name: 'App', run: () => (started.push('App'), later(30, 'shown')) },
        { name: 'Slack', run: () => (started.push('Slack'), later(1, new Error('not posted (ratelimited)'))) },
      ],
      SIDE_BY_SIDE_BYTES + 1,
      '/nowhere/x',
      late,
      { waitMs: 10 },
    );
    expect(started).toEqual(['App']);
    expect(d.answer).toEqual({ ok: true, clauses: ['App: uploading', 'Slack: uploading'] });
    const all = await d.done;
    expect(started).toEqual(['App', 'Slack']);
    expect(all.map((s) => s.ok)).toEqual([true, false]);
    expect(late).toHaveBeenCalledWith('Slack: not posted (ratelimited)');
  });

  it('fails when no surface shows the file', async () => {
    const d = await deliver([{ name: 'Slack', run: () => later(1, new Error('not posted (x)')) }], 10, '/nowhere/x', () => {});
    expect(d.answer).toEqual({ ok: false, clauses: ['Slack: not posted (x)'] });
  });
});

describe('slackClause', () => {
  it('posts a link to the app for a file Slack does not take', async () => {
    const upload = vi.fn();
    const link = vi.fn(async () => true);
    expect(await slackClause(1_050_000_000, upload, link)).toBe('too large for Slack (1001 MB); a link to the app was posted instead');
    expect(upload).not.toHaveBeenCalled();
  });

  it('does not claim a link it could not make', async () => {
    expect(await slackClause(1_050_000_000, vi.fn(), async () => false)).toBe('too large for Slack (1001 MB); a note saying so was posted, with no link to the app');
  });

  it('names a missing scope', async () => {
    const e = Object.assign(new Error('x'), { data: { error: 'missing_scope' } });
    await expect(slackClause(1, async () => Promise.reject(e), async () => false)).rejects.toThrow('not posted (missing_scope; the Slack app needs the files:write scope; reinstall it)');
  });
});

describe('deliver, with no surface or a row left unsettled', () => {
  it('is a failure with no surface at all', async () => {
    expect((await deliver([], 10, '/nowhere/x', () => {})).answer.ok).toBe(false);
  });

  it('keeps the copy when the store row is not settled', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'keep-'));
    const copy = path.join(dir, 'at_x', 'f.png');
    mkdirSync(path.dirname(copy));
    writeFileSync(copy, 'png!');
    const d = await deliver([{ name: 'App', run: async () => Promise.reject(new Error('not stored (down)')) }], 4, copy, () => {}, { keepCopy: () => true });
    await d.done;
    expect(existsSync(copy)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});
