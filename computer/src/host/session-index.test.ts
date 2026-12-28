import { expect, it } from 'vitest';
import { type SessionNames, sessionIndex } from './session-index.js';

const [A, B] = ['cs_0123456789abcdef', 'cs_fedcba9876543210'];

it('a session has one entry: what a new one displaces is answered, and takes nothing of the new one away as it goes', () => {
  const t = sessionIndex<SessionNames>();
  const [old, now, other] = [{ sessionId: A }, { sessionId: A }, { sessionId: B }];
  expect([t.add(old), t.add(other), t.add(now), t.add(now)]).toEqual([undefined, undefined, old, undefined]);
  t.remove(old); // a displaced runner's socket closing later
  expect(t.find({ sessionId: A })).toBe(now);
  expect([t.has(old), t.size]).toEqual([false, 2]);
  expect(() => t.add({ sessionId: '' })).toThrow(); // a spare is of no session
});
