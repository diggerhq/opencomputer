import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deliver } from './send-file-deliver.js';

describe('deliver, with no surface or a row left unsettled', () => {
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
