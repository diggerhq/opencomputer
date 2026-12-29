import { describe, expect, it } from 'vitest';
import type { RunnerToHost, SessionReport } from '../protocol.js';
import { adoption } from './adoption.js';

const report = (forkPath: string): RunnerToHost => ({ t: 'report', report: { sessionId: 'k', status: 'idle', forkPath } as SessionReport });

function setup(verify: boolean, complete = (p?: string) => p === '/done', timeoutMs = 1000) {
  const log: string[] = [];
  const a = adoption({ verify, complete, timeoutMs, take: (m) => log.push(m ? `take ${m.t}` : 'take'), stop: (why) => log.push(`stop: ${why}`),
    gone: () => log.push('gone') });
  return { a, log };
}

describe('adoption', () => {
  it('a running runner in an incomplete fork (host died mid-fork) is stopped, never taken on', async () => {
    const { a, log } = setup(true, undefined, 5);
    expect(a.message(report('/partial'))).toBe(false);
    expect(a.message(report('/partial'))).toBe(false); // its `stopped` report
    a.closed();
    await new Promise((r) => setTimeout(r, 20)); // past the timeout
    expect(log).toEqual(['stop: its fork /partial is incomplete']);
    expect(a.state).toBe('stopped');
  });
});
