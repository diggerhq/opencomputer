import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { storageNames } from '../../workspaces/clones.js';
import { type SandboxRecord, sandboxRecords, sessionIn } from './records.js';

let dir: string;
beforeEach(() => void (dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'records-')), 'sandboxes')));
afterEach(() => rmSync(path.dirname(dir), { recursive: true, force: true }));

const rec = (id: string, over: Partial<SandboxRecord> = {}): SandboxRecord =>
  ({ id, person: 'U1', key: 'slack:C1:1.2', createdAt: '2026-11-12T00:00:00.000Z', usedAt: '2026-11-12T00:00:00.000Z', ...over });
/** What a start looks its record up by. */
const thread = (dir: string, key: string, sessionId = 'cs_0000000000000009') => ({ sessionId, storage: storageNames({ key }), owner: { id: null, dir, gitName: 'A', gitEmail: 'a@x' } });
const A = '00000000000000aa';
const B = '00000000000000bb';

describe('sandbox records', () => {
  it('finds a thread by person and key, and survives a restart', () => {
    const r = sandboxRecords(dir);
    r.write(rec(A));
    r.write(rec(B, { person: 'U2' }));
    expect(r.find(thread('U1', 'slack:C1:1.2'))?.id).toBe(A);
    expect(r.find(thread('U2', 'slack:C1:1.2'))?.id).toBe(B);
    expect(r.find(thread('U1', 'other'))).toBeUndefined();
    const again = sandboxRecords(dir);
    expect(again.all().map((x) => x.id).sort()).toEqual([A, B]);
    expect(again.get(A)).toEqual(rec(A));
  });

  it("names a session of a folder to ask in the name of: one that runs, else one that starts, never an ended one or another folder's", () => {
    const [one, two, other] = ['cs_0000000000000001', 'cs_0000000000000002', 'cs_0000000000000003'];
    const all = [
      rec(A, { person: 'bot-b', sessionId: one, usedAt: '2026-11-12T00:00:00.000Z' }),
      rec(B, { person: 'bot-b', sessionId: two, usedAt: '2026-11-13T00:00:00.000Z' }),
      rec('00000000000000cc', { person: 'U1', sessionId: other, usedAt: '2026-11-14T00:00:00.000Z' }),
      rec('00000000000000dd', { person: 'bot-b', usedAt: '2026-11-15T00:00:00.000Z' }), // from before ids: of no session known
    ];
    const [no, yes] = [() => false, () => true];
    expect(sessionIn(all, 'bot-b', yes, no)).toBe(two); // the last used of those that run
    expect(sessionIn(all, 'bot-b', (id) => id === A, yes)).toBe(one);
    expect(sessionIn(all, 'bot-b', no, (s) => s === one)).toBe(one);
    expect(sessionIn(all, 'bot-b', no, no)).toBeUndefined();
    expect(sessionIn(all, 'bot-c', yes, yes)).toBeUndefined();
  });

  it('finds a thread by its session id first, then a record from before it had one, then one its row gave another id', () => {
    const [old, now] = ['cs_0000000000000001', 'cs_0000000000000002'];
    const find = (...rs: SandboxRecord[]) => {
      const r = sandboxRecords(path.join(dir, String(Math.random())));
      for (const x of rs) r.write(x);
      return r.find(thread('U1', 'slack:C1:1.2', now))?.id;
    };
    expect(find(rec(A), rec(B, { sessionId: now }))).toBe(B);
    expect(find(rec(A, { sessionId: old }), rec(B))).toBe(B);
    expect(find(rec(A, { sessionId: old }))).toBe(A);
    expect(find(rec(A, { sessionId: now, person: 'U2' }))).toBeUndefined();
  });

  it("says when a folder's last record is deleted, not before", () => {
    const emptied: string[] = [];
    const r = sandboxRecords(dir, (person) => emptied.push(person));
    for (const x of [rec(A), rec(B), rec('00000000000000cc', { person: 'U2' })]) r.write(x);
    r.delete(A);
    expect(emptied).toEqual([]);
    r.delete(B);
    r.delete(B); // no record any more: nothing to say
    expect(emptied).toEqual(['U1']);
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
