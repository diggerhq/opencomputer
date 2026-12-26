import { mkdtempSync, rmSync, statSync } from 'node:fs';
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
});
