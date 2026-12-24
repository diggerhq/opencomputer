import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ofAnotherRelease, runnerWire, speaksThisRelease, updateOnClose, updateOnWelcome } from './release.js';

/** A release root with these files under src/. */
function release(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'release-'));
  mkdirSync(path.join(root, 'src'));
  for (const [f, text] of Object.entries(files)) writeFileSync(path.join(root, 'src', f), text);
  return root;
}

describe('release', () => {
  it('asks for the self-update on close 4426 and on no other code', () => {
    const wrote: string[] = [];
    expect(updateOnClose(1006, '/run/sp', (f) => wrote.push(f))).toBe(false);
    expect(updateOnClose(4010, '/run/sp', (f) => wrote.push(f))).toBe(false);
    expect(wrote).toEqual([]);
    expect(updateOnClose(4426, '/run/sp', (f) => wrote.push(f))).toBe(true);
    expect(wrote).toEqual(['/run/sp/update-now']);
  });

  it('speaks a welcome from the oldest protocol it knows to its own, and asks for the update otherwise', () => {
    const wrote: string[] = [];
    const w = (f: string) => void wrote.push(f);
    expect(updateOnWelcome(6, 7, '/run/sp', w, 6)).toBe(false);
    expect(updateOnWelcome(7, 7, '/run/sp', w, 6)).toBe(false);
    expect(wrote).toEqual([]);
    expect(updateOnWelcome(8, 7, '/run/sp', w, 6)).toBe(true);
    expect(updateOnWelcome(5, 7, '/run/sp', w, 6)).toBe(true);
    // Without a minimum, one number.
    expect(updateOnWelcome(6, 7, '/run/sp', w)).toBe(true);
    expect(wrote).toEqual(['/run/sp/update-now', '/run/sp/update-now', '/run/sp/update-now']);
  });

  it('a request that cannot be written does not throw', () => {
    expect(updateOnClose(4426, '/run/sp', () => { throw new Error('EACCES'); })).toBe(true);
  });

  it('picks the runners another release started', () => {
    const mine = { id: 'a', report: { runnerVersion: 'abc' } };
    const old = { id: 'b', report: { runnerVersion: 'old' } };
    const silent = { id: 'c', report: {} };
    expect(ofAnotherRelease([mine, old, silent], 'abc').map((r) => r.id)).toEqual(['b', 'c']);
  });

  it('hashes the host-runner frames: the same files the same wire, a change to any of them another', () => {
    const base = { 'protocol.ts': 'a', 'protocol-api.ts': 'b', 'ipc.ts': 'c', 'other.ts': 'x' };
    const w = runnerWire(release(base));
    expect(w).toMatch(/^[0-9a-f]{16}$/);
    expect(runnerWire(release({ ...base, 'other.ts': 'changed', 'protocol.test.ts': 't' }))).toBe(w);
    expect(runnerWire(release({ ...base, 'protocol-api.ts': 'b2' }))).not.toBe(w);
    expect(runnerWire(release({ ...base, 'ipc.ts': 'c2' }))).not.toBe(w);
    expect(runnerWire(release({ ...base, 'protocol-new.ts': 'n' }))).not.toBe(w);
    expect(runnerWire(release({ 'ipc.ts': 'c' }))).toBeUndefined();
    expect(runnerWire('/nonexistent')).toBeUndefined();
  });

  it('keeps a runner of another release only when it reports this release\'s wire', () => {
    expect(speaksThisRelease({ report: { runnerWire: 'w1' } }, 'w1')).toBe(true);
    expect(speaksThisRelease({ report: { runnerWire: 'w0' } }, 'w1')).toBe(false);
    expect(speaksThisRelease({ report: {} }, 'w1')).toBe(false);
    expect(speaksThisRelease({}, 'w1')).toBe(false);
    expect(speaksThisRelease({ report: { runnerWire: 'w1' } }, undefined)).toBe(false);
  });
});
