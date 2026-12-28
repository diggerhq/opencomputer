import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkAndCopy, listCopies } from './sent-copy.js';

const cwd = mkdtempSync(path.join(os.tmpdir(), 'sent-'));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const SECRET = ['leaked', 'marker', 'value'].join('-');
const leaks = { foundIn: (b: Buffer) => (b.includes(SECRET) ? 'KEY' : undefined), longest: () => SECRET.length };

describe('checkAndCopy', () => {
  it('finds a secret that spans two chunks of the stream, and keeps nothing', async () => {
    const big = Buffer.alloc((1 << 20) - 5, 'x');
    writeFileSync(path.join(cwd, 'big.bin'), Buffer.concat([big, Buffer.from(SECRET), Buffer.alloc(100, 'y')]));
    const id = 'at_1123456789abcdef';
    expect(await checkAndCopy(path.join(cwd, 'big.bin'), cwd, id, '', leaks)).toEqual({ leaked: 'KEY' });
    expect(existsSync(path.join(cwd, '.sent', id))).toBe(false);
  });
});

describe('listCopies, beside a send still copying', () => {
  it('leaves a fresh directory without meta.json, and removes a stale one', async () => {
    const fresh = path.join(cwd, '.sent', 'at_8123456789abcdef');
    const stale = path.join(cwd, '.sent', 'at_9123456789abcdef');
    mkdirSync(fresh, { recursive: true });
    mkdirSync(stale, { recursive: true });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(stale, old, old);
    await listCopies(cwd);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });
});

describe('listCopies, with a meta.json naming a path', () => {
  it('skips a copy whose name is not a plain file name, so nothing outside .sent/<id>/ is uploaded or removed', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sent-name-'));
    const ws = path.join(root, 'ws');
    const outside = path.join(root, 'keep.txt');
    writeFileSync(outside, 'keep');
    for (const [i, name] of ['../../keep.txt', '..', 'a/b.txt', ''].entries()) {
      const id = `at_${i}a23456789abcdef`;
      mkdirSync(path.join(ws, '.sent', id), { recursive: true });
      writeFileSync(path.join(ws, '.sent', id, 'meta.json'), JSON.stringify({ attachmentId: id, eventId: 'ev_1', turnId: null, name, mimetype: 'text/plain', bytes: 4 }));
    }
    expect(await listCopies(ws)).toEqual([]);
    expect(readFileSync(outside, 'utf8')).toBe('keep');
    rmSync(root, { recursive: true, force: true });
  });
});
