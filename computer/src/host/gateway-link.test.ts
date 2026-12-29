// The redial after a close (work 211): a host's link closes at every deploy and every move of its Computer, and what
// the host asks the gateway for (tokens.ts) waits for the next link. Tested because the wait is the whole pause.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { gatewayLink, redialWait } from './gateway-link.js';

describe('gateway link', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function linked() {
    const socks: EventEmitter[] = [];
    const link = gatewayLink(
      { url: () => 'ws://gateway', token: () => 't', hello: () => ({ t: 'hello', hostId: 'h' }) as never, message: () => {} },
      () => {
        const s = Object.assign(new EventEmitter(), { readyState: 1, send: () => {}, ping: () => {}, terminate: () => {} });
        socks.push(s);
        return s as unknown as WebSocket;
      },
    );
    link.dial();
    const close = (code: number) => (socks.at(-1)!.emit('open'), socks.at(-1)!.emit('close', code));
    return { socks, close };
  }

  it('dials again within 100 ms of a close with 1012', async () => {
    const { socks, close } = linked();
    close(1012);
    await vi.advanceTimersByTimeAsync(100);
    expect(socks.length).toBe(2);
  });

  it('waits out the backoff after any other close: 750 to 1250 ms the first time', async () => {
    const { socks, close } = linked();
    close(1006);
    await vi.advanceTimersByTimeAsync(749);
    expect(socks.length).toBe(1);
    await vi.advanceTimersByTimeAsync(501);
    expect(socks.length).toBe(2);
  });

  it('meets the backoff when 1012 comes again within 30 s, and dials at once after that', async () => {
    const { socks, close } = linked();
    close(1012);
    await vi.advanceTimersByTimeAsync(100);
    close(1012);
    await vi.advanceTimersByTimeAsync(749);
    expect(socks.length).toBe(2);
    await vi.advanceTimersByTimeAsync(501);
    expect(socks.length).toBe(3);
    await vi.advanceTimersByTimeAsync(30_000);
    close(1012);
    await vi.advanceTimersByTimeAsync(100);
    expect(socks.length).toBe(4);
  });

  it('the wait is the backoff with a quarter of jitter either way, or under 100 ms', () => {
    expect([redialWait(1006, 1000, false, 0), redialWait(1006, 1000, false, 1), redialWait(1012, 1000, false, 0)]).toEqual([750, 1250, 750]);
    expect([redialWait(1012, 8000, true, 0), redialWait(1012, 8000, true, 1)]).toEqual([0, 100]);
  });
});
