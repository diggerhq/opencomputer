import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { previewPorts, registration } from './preview-ports.js';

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

  it('an owed name keeps the number it was registered with, whether or not its sandbox had a record, across a restart', () => {
    const f = file();
    const t = previewPorts(f);
    t.setName(t.assign('a', 3000).entry.virtual, 'demo');
    t.setName(t.assign('b', 3000).entry.virtual, 'shop');
    t.owe('demo', 'T1:C1:1.2');
    t.owe('shop', '');
    t.releaseAll('a');
    t.releaseAll('b');
    const again = previewPorts(f);
    expect(again.owed()).toEqual([{ name: 'demo', from: 'T1:C1:1.2', virtual: 30000 }, { name: 'shop', from: '', virtual: 30001 }]);
    expect(again.owed().map(registration)).toEqual([{ port: 30000 }, { port: 30001 }]);
  });

  it('reads what the releases before and after wrote: a session key, no address, an id', () => {
    const f = file();
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ next: 30002, entries: [], owed: [{ name: 'key', from: 'T1:C1:1.2' }, { name: 'empty', from: '' }, { name: 'id', from: 'cs_4k7m2p9q3r8s5t6v' }, { name: 'odd', from: '', virtual: 22 }] }));
    expect(previewPorts(f).owed().map((x) => [x.name, registration(x)])).toEqual([
      ['key', { runnerKey: 'T1:C1:1.2' }], ['empty', null], ['id', { sessionId: 'cs_4k7m2p9q3r8s5t6v' }], ['odd', null],
    ]);
  });

  it('a name given to another sandbox is not owed any more', () => {
    const f = file();
    const t = previewPorts(f);
    t.setName(t.assign('a', 3000).entry.virtual, 'demo');
    t.owe('demo', '');
    t.releaseAll('a');
    t.setName(t.assign('b', 3000).entry.virtual, 'demo');
    expect(previewPorts(f).owed()).toEqual([]);
  });
});
