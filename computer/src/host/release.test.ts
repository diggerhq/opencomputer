import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runnerWire, speaksThisRelease, updateOnClose, updateOnWelcome, wireFiles } from './release.js';

/** A release root with these files under src/. */
function release(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'release-'));
  mkdirSync(path.join(root, 'src'));
  mkdirSync(path.join(root, 'contracts/host'), { recursive: true });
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

  it('speaks a welcome of its own protocol only, and asks for the update otherwise', () => {
    const wrote: string[] = [];
    const w = (f: string) => void wrote.push(f);
    expect(updateOnWelcome(9, 9, '/run/sp', w)).toBe(false);
    expect(wrote).toEqual([]);
    expect(updateOnWelcome(8, 9, '/run/sp', w)).toBe(true);
    expect(updateOnWelcome(10, 9, '/run/sp', w)).toBe(true);
    expect(wrote).toEqual(['/run/sp/update-now', '/run/sp/update-now']);
  });

  it('hashes the host-runner frames: the same files the same wire, a change to any of them another', () => {
    const base = { '../contracts/host/shapes.ts': 's', 'protocol.ts': 'a', 'protocol-api.ts': 'b', 'ipc.ts': 'c', 'other.ts': 'x' };
    const w = runnerWire(release(base));
    expect(w).toMatch(/^[0-9a-f]{16}$/);
    expect(runnerWire(release({ ...base, 'other.ts': 'changed', 'protocol.test.ts': 't' }))).toBe(w);
    expect(runnerWire(release({ ...base, 'protocol-api.ts': 'b2' }))).not.toBe(w);
    expect(runnerWire(release({ ...base, 'ipc.ts': 'c2' }))).not.toBe(w);
    expect(runnerWire(release({ ...base, 'protocol-new.ts': 'n' }))).not.toBe(w);
    expect(runnerWire(release({ ...base, '../contracts/host/shapes.ts': 's2' }))).not.toBe(w);
    expect(runnerWire(release({ 'ipc.ts': 'c' }))).toBeUndefined();
    expect(runnerWire('/nonexistent')).toBeUndefined();
  });

  it('hashes all that shapes those frames: a wire file imports no module outside the hashed ones', () => {
    // Nothing in these is on the wire: a logger, an opaque batch, and the address of a Slack button (gateway and Slack).
    const outside = ['src/log.ts', 'src/telemetry/emitter.ts', 'src/action-ids.ts'];
    const root = path.resolve(import.meta.dirname, '../..');
    const files = wireFiles(root);
    expect(files).toContain('src/ipc.ts');
    const imported = files.flatMap((f) =>
      [...readFileSync(path.join(root, f), 'utf8').matchAll(/(?:from|import)\s*\(?\s*'(\.[^']+)'/g)].map((m) => path.join(path.dirname(f), m[1]!).replace(/\.js$/, '.ts')),
    );
    expect(imported.length).toBeGreaterThan(5);
    expect(imported.filter((f) => !files.includes(f) && !outside.includes(f))).toEqual([]);
  });

  it('keeps a runner of another release only when it reports this release\'s wire', () => {
    expect(speaksThisRelease({ report: { runnerWire: 'w1' } }, 'w1')).toBe(true);
    expect(speaksThisRelease({ report: { runnerWire: 'w0' } }, 'w1')).toBe(false);
    expect(speaksThisRelease({ report: {} }, 'w1')).toBe(false);
    expect(speaksThisRelease({}, 'w1')).toBe(false);
    expect(speaksThisRelease({ report: { runnerWire: 'w1' } }, undefined)).toBe(false);
  });
});
