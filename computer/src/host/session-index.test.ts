import { describe, expect, it } from 'vitest';
import type { SessionSpec } from '../protocol.js';
import { type SessionNames, foundNames, sessionIndex, specOfStart } from './session-index.js';

const [A, B] = ['cs_0123456789abcdef', 'cs_fedcba9876543210'];
const K = 'C1:1.1';

describe('the session a runner found running serves', () => {
  it('is the one it writes, then its record\'s, then its key when that is an id', () => {
    expect(foundNames(K, A, { key: K, sessionId: B })).toEqual({ key: K, sessionId: A }); // `register` then refuses the two that differ
    expect(foundNames(K, undefined, { key: K, sessionId: B })).toEqual({ key: K, sessionId: B });
    expect(foundNames(A, undefined, { key: A })).toEqual({ key: A, sessionId: A });
    expect(foundNames(K, undefined, { key: K })).toEqual({ key: K, sessionId: undefined });
  });
});

describe('the index of sessions', () => {
  it('finds a session by id, by key for one from before it had an id, and binds that one once', () => {
    const t = sessionIndex<SessionNames>();
    const x: SessionNames = { key: K };
    t.add(x);
    expect(t.find({ key: K, sessionId: A })).toBe(x);
    t.bind(x, { key: K, sessionId: A });
    t.bind(x, { key: K, sessionId: B });
    expect(x.sessionId).toBe(A);
    expect(t.find({ key: 'other', sessionId: A })).toBe(x);
    t.remove(x);
    expect([t.find({ key: K, sessionId: A }), t.named(K), t.size]).toEqual([undefined, undefined, 0]);
  });

  it('gives a session one entry: what a new one displaces, under either name, is answered and gone', () => {
    const t = sessionIndex<SessionNames>();
    const [byId, byKey, now] = [{ key: 'C2:2.2', sessionId: A }, { key: K }, { key: K, sessionId: A }];
    t.add(byId), t.add(byKey);
    expect(t.add(now)).toEqual([byId, byKey]);
    t.remove(byKey); // a displaced runner's socket closing later takes nothing of the new one's away
    expect([...t.values()]).toEqual([now]);
    expect(t.find({ key: K, sessionId: A })).toBe(now);
  });
});

describe('the role of a start', () => {
  const session = { key: A, sessionId: A } as SessionSpec;
  it("is the spec's, the frame's for a gateway that says it only there, and none when they differ", () => {
    expect(specOfStart({ session: { ...session, role: { name: 'actor' } } })?.role).toEqual({ name: 'actor' });
    expect(specOfStart({ session, role: { name: 'start' } })?.role).toEqual({ name: 'start' });
    expect(specOfStart({ session })?.role).toBeNull();
    expect(specOfStart({ session: { ...session, role: { name: 'track', trackId: '1' } }, role: { name: 'track', trackId: '2' } })).toBeUndefined();
  });
});
