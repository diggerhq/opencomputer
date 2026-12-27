import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type SandboxRecord, sandboxRecords } from './records.js';

let dir: string;
beforeEach(() => void (dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'records-')), 'sandboxes')));
afterEach(() => rmSync(path.dirname(dir), { recursive: true, force: true }));

const rec = (id: string, over: Partial<SandboxRecord> = {}): SandboxRecord =>
  ({ id, person: 'U1', key: 'slack:C1:1.2', createdAt: '2026-11-12T00:00:00.000Z', usedAt: '2026-11-12T00:00:00.000Z', ...over });
const A = '00000000000000aa';
const B = '00000000000000bb';

describe('sandbox records', () => {
  it('finds a thread by person and key, and survives a restart', () => {
    const r = sandboxRecords(dir);
    r.write(rec(A));
    r.write(rec(B, { person: 'U2' }));
    expect(r.find('U1', 'slack:C1:1.2')?.id).toBe(A);
    expect(r.find('U2', 'slack:C1:1.2')?.id).toBe(B);
    expect(r.find('U1', 'other')).toBeUndefined();
    const again = sandboxRecords(dir);
    expect(again.all().map((x) => x.id).sort()).toEqual([A, B]);
    expect(again.get(A)).toEqual(rec(A));
  });

  it('says which record files are there but did not load, until one is written again', () => {
    sandboxRecords(dir);
    writeFileSync(path.join(dir, `${A}.json`), '{"id":"00000000000000aa","person":"U1","ke');
    writeFileSync(path.join(dir, `${B}.json`), '');
    writeFileSync(path.join(dir, 'notes.json'), '{');
    const r = sandboxRecords(dir);
    expect(r.all()).toEqual([]);
    expect(r.get(A)).toBeUndefined();
    expect(r.unread().sort()).toEqual([A, B]);
    r.write(rec(A));
    expect(r.unread()).toEqual([B]);
  });
});
