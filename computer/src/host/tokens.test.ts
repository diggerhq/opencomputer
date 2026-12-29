import { existsSync, mkdtempSync, readlinkSync, statSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTelemetry } from '../telemetry/emitter.js';
import type { HostToGateway } from '../gateway-protocol.js';
import { tokenSocketFor } from '../ipc.js';
import { HOLD_MS, freshTokenDir, tokenRelay } from './tokens.js';

describe('token relay', () => {
  it("gives each runner its own socket in a setgid directory it cannot write, gone when the runner goes", async () => {
    const tm = createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} });
    const root = mkdtempSync(path.join(tmpdir(), 'tokens-'));
    const relay = tokenRelay(() => false, tm);
    const dir = freshTokenDir(root);
    // 02750: the sockets made here keep SP_RUN's group, so runners running as another user still reach them (work 077).
    expect(statSync(dir).mode & 0o7777).toBe(0o2750);
    const serving = relay.serveRunner(root, 'r1', () => 'T1:C1:1.1');
    expect(relay.serveRunner(root, 'r1', () => 'T1:C2:2.2')).toBe(serving); // once per runner
    const sock = path.join(dir, 'r1.sock');
    expect(sock).toBe(tokenSocketFor(root, 'r1'));
    await vi.waitFor(() => expect(existsSync(sock)).toBe(true));
    // Work 103: in a run root that is not the host's, the name the helpers know leads to the runner's own socket.
    expect(readlinkSync(path.join(root, 'token.sock'))).toBe('tokens/r1.sock');
    serving.close();
    await vi.waitFor(() => expect(existsSync(sock)).toBe(false));
  });

  it("the helpers' socket gives GitHub tokens for the definition's repositories and nothing else", async () => {
    const asked: Extract<HostToGateway, { t: 'token' }>[] = [];
    const tm = createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} });
    const relay = tokenRelay((m) => {
      asked.push(m);
      queueMicrotask(() => relay.answer({ id: m.id, result: { token: 'ghs_h', expiresAt: new Date(Date.now() + 3600_000).toISOString() } }));
      return true;
    }, tm);
    const dir = mkdtempSync(path.join(tmpdir(), 'tokens-'));
    const socket = path.join(dir, 'token.sock');
    const server = relay.serveHelper(socket, () => ['Acme/Widgets']);
    await new Promise((r) => server.once('listening', r));
    const ask = (req: unknown) =>
      new Promise<{ token?: string; error?: string }>((resolve, reject) => {
        const c = net.connect(socket, () => c.write(JSON.stringify(req) + '\n'));
        let got = '';
        c.on('data', (d) => (got += d)).on('end', () => resolve(JSON.parse(got))).on('error', reject);
      });
    try {
      expect(await ask({ repos: ['acme/widgets.git'] })).toMatchObject({ token: 'ghs_h' });
      expect(asked).toEqual([expect.objectContaining({ repos: ['acme/widgets.git'] })]);
      expect(await ask({ repos: ['acme/widgets', 'acme/other'] })).toEqual({ error: 'not a repository of this workspace' });
      expect(await ask({})).toEqual({ error: 'not a repository of this workspace' });
      expect(await ask({ repos: 'acme/widgets' })).toEqual({ error: 'not a repository of this workspace' });
      expect(await ask({ kind: 'opencomputer' })).toEqual({ error: "this socket gives GitHub tokens, thread mirrors' and the organization memory's credential only" });
      expect(await ask({ kind: 'automation-repo', repos: ['acme/widgets'] })).toEqual({ error: "this socket gives GitHub tokens, thread mirrors' and the organization memory's credential only" });
      expect(await ask({ kind: 'memory-repo' })).toEqual({ error: "this socket gives GitHub tokens, thread mirrors' and the organization memory's credential only" });
      expect(asked.length).toBe(1);
    } finally {
      server.close();
    }
  });

  it("the helpers' socket gives a thread mirror's credential for one repository of the definition; a session's socket never does", async () => {
    const asked: Extract<HostToGateway, { t: 'token' }>[] = [];
    const tm = createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} });
    const relay = tokenRelay((m) => {
      asked.push(m);
      queueMicrotask(() => relay.answer({ id: m.id, result: { token: `t_${m.kind ?? 'github'}`, expiresAt: new Date(Date.now() + 3600_000).toISOString() } }));
      return true;
    }, tm);
    const dir = mkdtempSync(path.join(tmpdir(), 'tokens-'));
    const socket = path.join(dir, 'token.sock');
    const shared = path.join(dir, 'shared.sock');
    const server = relay.serveHelper(socket, () => ['Acme/Widgets']);
    const session = relay.serve(shared, () => 'T1:C1:1.1');
    await Promise.all([new Promise((r) => server.once('listening', r)), new Promise((r) => session.once('listening', r))]);
    const ask = (sock: string, req: unknown) =>
      new Promise<{ token?: string; error?: string }>((resolve, reject) => {
        const c = net.connect(sock, () => c.write(JSON.stringify(req) + '\n'));
        let got = '';
        c.on('data', (d) => (got += d)).on('end', () => resolve(JSON.parse(got))).on('error', reject);
      });
    try {
      expect(await ask(socket, { kind: 'thread-mirror', repos: ['Acme/Widgets'] })).toMatchObject({ token: 't_thread-mirror' });
      expect(asked).toEqual([expect.objectContaining({ kind: 'thread-mirror', repos: ['acme/widgets'] })]);
      expect(await ask(socket, { kind: 'thread-mirror', repos: ['acme/other'] })).toEqual({ error: 'not a repository of this workspace' });
      expect(await ask(socket, { kind: 'thread-mirror' })).toEqual({ error: 'not a repository of this workspace' });
      expect(await ask(socket, { kind: 'thread-mirror', repos: ['acme/widgets', 'acme/widgets'] })).toEqual({ error: 'a thread mirror is for one repository' });
      // A session asking for it gets a GitHub token, which Code.Storage refuses.
      expect(await ask(shared, { kind: 'thread-mirror', repos: ['acme/widgets'] })).toMatchObject({ token: 't_github' });
      expect(asked.map((m) => m.kind)).toEqual(['thread-mirror', undefined]);
    } finally {
      server.close();
      session.close();
    }
  });

  // What a grant removed on GitHub can be outlived by: a token is good for its hour, and none is handed out twice past its 55th minute.
  it('hands a token out again until 5 minutes before it expires, then asks for another', async () => {
    vi.useFakeTimers();
    try {
      let asked = 0;
      const relay = tokenRelay((m) => {
        relay.answer({ id: m.id, result: { token: `t${++asked}`, expiresAt: new Date(Date.now() + 3600_000).toISOString() } });
        return true;
      }, createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} }));
      const token = async () => (await relay.request('cs_bot', ['acme/site'])).token;
      expect(await token()).toBe('t1');
      await vi.advanceTimersByTimeAsync(55 * 60_000 - 1000);
      expect(await token()).toBe('t1'); // being asked for does not lengthen it
      await vi.advanceTimersByTimeAsync(2000);
      expect(await token()).toBe('t2');
    } finally {
      vi.useRealTimers();
    }
  });

  // Work 211: a host's link closes at every deploy and every move of its Computer; no asker of a token retries.
  describe('over a redial', () => {
    const tm = () => createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} });
    const good = (token: string) => ({ token, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    /** A relay on a link the test opens and closes: `asked` is what reached the gateway. */
    function onLink(dialed = true) {
      const asked: string[] = [];
      const link = { up: false };
      const relay = tokenRelay((m) => link.up && (asked.push(m.id), true), tm());
      if (dialed) relay.dialing();
      return { asked, link, relay };
    }

    it('holds a request made with no link and sends it on welcome', async () => {
      vi.useFakeTimers();
      try {
        const { asked, link, relay } = onLink();
        const p = relay.request('s', ['acme/site']);
        await vi.advanceTimersByTimeAsync(1300);
        expect(asked).toEqual([]);
        link.up = true;
        relay.linked();
        expect(asked.length).toBe(1);
        relay.answer({ id: asked[0]!, result: good('t1') });
        expect((await p).token).toBe('t1');
        await vi.advanceTimersByTimeAsync(HOLD_MS); // the hold's end does nothing to an answered request
        expect((await relay.request('s', ['acme/site'])).token).toBe('t1');
      } finally {
        vi.useRealTimers();
      }
    });

    it('counts the 5 s of a request made during boot from the first dial', async () => {
      vi.useFakeTimers();
      try {
        const { asked, link, relay } = onLink(false);
        let failed: string | undefined;
        const p = relay.request('s', ['acme/site']);
        p.catch((e) => (failed = e.message));
        await vi.advanceTimersByTimeAsync(HOLD_MS + 2000); // boot outlasts the hold
        expect(failed).toBeUndefined();
        relay.dialing();
        await vi.advanceTimersByTimeAsync(1000);
        link.up = true;
        relay.linked();
        relay.answer({ id: asked[0]!, result: good('t1') });
        expect((await p).token).toBe('t1');
        // With no link after the dial, a second one fails 5 s after the dial, and the whole request still ends at 15 s.
        link.up = false;
        relay.request('s2', ['acme/site']).catch((e) => (failed = e.message));
        await vi.advanceTimersByTimeAsync(HOLD_MS);
        expect(failed).toBe('gateway not connected');
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails a request held for 5 s, not sooner, and does not cache the failure', async () => {
      vi.useFakeTimers();
      try {
        const { asked, link, relay } = onLink();
        let failed: string | undefined;
        relay.request('s', ['acme/site']).catch((e) => (failed = e.message));
        await vi.advanceTimersByTimeAsync(HOLD_MS - 1);
        expect(failed).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(failed).toBe('gateway not connected');
        link.up = true;
        relay.linked(); // nothing left to send
        expect(asked).toEqual([]);
        const again = relay.request('s', ['acme/site']);
        relay.answer({ id: asked[0]!, result: good('t2') });
        expect((await again).token).toBe('t2');
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends again, after welcome, a request the closed link left unanswered; later askers of the key get that answer', async () => {
      vi.useFakeTimers();
      try {
        const { asked, link, relay } = onLink();
        link.up = true;
        const first = relay.request(undefined, undefined, 'memory-repo');
        expect(asked.length).toBe(1);
        link.up = false;
        relay.unlinked();
        const later = relay.request(undefined, undefined, 'memory-repo'); // shares the pending answer
        await vi.advanceTimersByTimeAsync(1300);
        link.up = true;
        relay.linked();
        expect(asked).toEqual([asked[0], asked[0]]); // the same request, once more
        relay.linked(); // a second welcome on the same link asks nothing
        expect(asked.length).toBe(2);
        relay.answer({ id: asked[1]!, result: good('t3') });
        expect((await first).token).toBe('t3');
        expect((await later).token).toBe('t3');
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails a request in flight at the close 5 s after it when no link comes back, not at its 15 s', async () => {
      vi.useFakeTimers();
      try {
        const { link, relay } = onLink();
        link.up = true;
        let failed: string | undefined;
        relay.request('s').catch((e) => (failed = e.message));
        await vi.advanceTimersByTimeAsync(2000);
        link.up = false;
        relay.unlinked();
        await vi.advanceTimersByTimeAsync(HOLD_MS - 1);
        expect(failed).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(failed).toBe('gateway not connected');
      } finally {
        vi.useRealTimers();
      }
    });

    it('a request sent before welcome is not sent twice, and one never answered still ends at 15 s', async () => {
      vi.useFakeTimers();
      try {
        const { asked, link, relay } = onLink();
        link.up = true;
        let failed: string | undefined;
        relay.request('s').catch((e) => (failed = e.message));
        relay.linked();
        expect(asked.length).toBe(1);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(failed).toBe('token request timed out');
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
