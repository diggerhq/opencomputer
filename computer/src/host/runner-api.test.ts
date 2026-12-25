import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runnerTokens } from './runner-api.js';

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const S = 'cs_0000000000000001';

describe('runnerTokens', () => {
  it('a restarted host derives the token a runner was started with, and no other runner or session has it', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'runner-api-'));
    const file = path.join(dir, 'state', 'runner-api.key');
    const a = runnerTokens(file);
    expect(a.known).toBe(false); // made now: no runner found has a token under it
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    const token = a('beef', S);
    expect(token).toHaveLength(43);
    const b = runnerTokens(file); // the host after it
    expect(b.known).toBe(true);
    expect(b('beef', S)).toBe(token);
    expect(b('beee', S)).not.toBe(token);
    expect(b('beef', 'cs_0000000000000002')).not.toBe(token);
    expect(b('bee', `f${S}`)).not.toBe(token); // the two ids never run together
  });

  it('a key that is not one is replaced: the tokens of the one before are no longer derived', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'runner-api-'));
    const file = path.join(dir, 'runner-api.key');
    const token = runnerTokens(file)('beef', S);
    writeFileSync(file, 'short');
    const c = runnerTokens(file);
    expect(c.known).toBe(false);
    expect(c('beef', S)).not.toBe(token);
    expect(Buffer.from(readFileSync(file, 'utf8'), 'base64url')).toHaveLength(32);
    expect(runnerTokens(file)('beef', S)).toBe(runnerTokens(file)('beef', S));
  });

  it('a key that cannot be saved is used for this host only, and says so', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'runner-api-'));
    writeFileSync(path.join(dir, 'file'), '');
    const t = runnerTokens(path.join(dir, 'file', 'runner-api.key')); // its directory cannot be made (2026-12-25: /data is root's)
    expect(t.known).toBe(false);
    expect(t('beef', S)).toBe(t('beef', S));
  });
});
