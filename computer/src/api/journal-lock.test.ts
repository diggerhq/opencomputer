import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileLock, LockError } from './journal-lock.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jlock-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('FileLock', () => {

  it('is dropped when the holding process dies (SIGKILL)', async () => {
    const f = path.join(dir, 'c');
    fs.writeFileSync(f, '');
    // A child node process takes the lock, says so, and is killed.
    const script = `import('${path.resolve('src/api/journal-lock.ts').replace(/'/g, "\\'")}').then(async (m) => { await m.FileLock.take(${JSON.stringify(f)}); console.log('held'); setInterval(() => {}, 1000); });`;
    const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (d: Buffer) => d.toString().includes('held') && resolve());
      child.once('exit', (c) => reject(new Error(`child exited ${c}`)));
    });
    await expect(FileLock.take(f)).rejects.toBeInstanceOf(LockError);
    child.kill('SIGKILL');
    const b = await FileLock.take(f, 3000);
    await b.release();
  }, 15_000);
});
