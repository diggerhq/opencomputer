import { describe, expect, it } from 'vitest';
import { ofAnotherRelease, updateOnClose, updateOnWelcome } from './release.js';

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
});
