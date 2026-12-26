import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { previewPorts } from './preview-ports.js';

const file = () => path.join(mkdtempSync(path.join(os.tmpdir(), 'sp-ports-')), 'state', 'previews.json');

describe('virtual preview ports', () => {
  it('goes round the range: a freed number is not the next one given', () => {
    const t = previewPorts(file(), { first: 100, last: 102 });
    expect(t.assign('a', 1).entry.virtual).toBe(100);
    expect(t.assign('a', 2).entry.virtual).toBe(101);
    t.release(100);
    expect(t.assign('b', 1).entry.virtual).toBe(102);
    expect(t.assign('b', 2).entry.virtual).toBe(100); // wrapped
    expect(() => t.assign('c', 1)).toThrow(/every preview port/);
    t.release(101);
    expect(t.assign('c', 1).entry.virtual).toBe(101);
  });

  it('keeps the table and its place in the round across a restart, in a 0600 file', () => {
    const f = file();
    const t = previewPorts(f);
    const a = t.assign('a', 3000).entry;
    t.setName(a.virtual, 'demo');
    t.assign('b', 3000);
    t.release(30001);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    const again = previewPorts(f);
    expect(again.all()).toEqual([{ virtual: 30000, id: 'a', port: 3000, name: 'demo' }]);
    expect(again.assign('c', 80).entry.virtual).toBe(30002);
    expect(JSON.parse(readFileSync(f, 'utf8'))).toMatchObject({ next: 30003 });
  });
});
