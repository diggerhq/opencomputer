// The platform does not know where a session works until the machine says so (work 211, S4): the contract's
// helpers then show every path whole and name no folder, instead of guessing one.

import { describe, expect, it } from 'vitest';
import { read, reader } from '../../../contracts/slack/journal-records.js';
import { fold, step } from '../../../contracts/slack/thread-fold.js';

describe('a working directory that is not known', () => {
  it('a turn says where the session works, and the fold shows paths from there', () => {
    const f = fold({ session: { mode: 'default' } });
    const r = reader();
    expect(read(r, { type: 'turn.started', turnId: 't1', data: {} })).toEqual([]);
    expect(read(r, { type: 'turn.started', turnId: 't1', data: { cwd: 'relative' } })).toEqual([]);
    const said = read(r, { type: 'turn.started', turnId: 't1', data: { cwd: '/home/me/app' } });
    expect(said).toEqual([{ type: 'where', cwd: '/home/me/app' }]);
    expect(step(f, { at: 1, ...said[0]! }).calls).toEqual([]);
    expect(f.session).toEqual({ mode: 'default', cwd: '/home/me/app' });
    // A turn recorded before the fact leaves what is known as it is.
    for (const i of read(r, { type: 'turn.started', turnId: 't2', data: {} })) step(f, { at: 2, ...i });
    expect(f.session.cwd).toBe('/home/me/app');
  });
});
