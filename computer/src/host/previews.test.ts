import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GatewayToHost, HostToGateway } from '../gateway-protocol.js';
import type { Cloudflared } from './cloudflared.js';
import { hostPreviews } from './previews.js';
import { previewPorts } from './sandbox/preview-ports.js';

type Answer = Extract<GatewayToHost, { t: 'previewed' | 'preview-cleaned' }>;
const tunnel = (): Cloudflared & { tokens: (string | undefined)[] } => {
  const tokens: (string | undefined)[] = [];
  return { tokens, set: (t) => tokens.push(t), stop: () => tokens.push('stopped'), running: false };
};

type Said = { result?: { url: string; name: string; port: number }; error?: string; outcome?: 'kept' };
/** The gateway's answer to `m`: a cleanup has a frame of its own. */
const answered = (m: HostToGateway, a: Said): Answer => {
  const id = (m as { id: string }).id;
  if (m.t === 'preview-cleanup') return { t: 'preview-cleaned', id, ...(a.error ? { error: a.error } : { outcome: a.outcome ?? 'released' }) } as Answer;
  return { t: 'previewed', id, ...a };
};

describe('host previews', () => {
  describe('on a host whose sessions run in containers', () => {
    const rig = (answer: (m: HostToGateway) => { result?: { url: string; name: string; port: number }; error?: string }) => {
      const asked: HostToGateway[] = [];
      const probed: [number, string][] = [];
      const ports = previewPorts(path.join(mkdtempSync(path.join(os.tmpdir(), 'sp-previews-')), 'previews.json'));
      const p = hostPreviews({
        ask: (m) => (asked.push(m), queueMicrotask(() => p.answer(answered(m, answer(m)))), true),
        tunnel: tunnel(),
        probe: async (port, host) => (probed.push([port, host]), { listening: true }),
        sandbox: { ports, run: (id) => `/run/x/sandbox/${id}` },
      });
      return { p, asked, probed, ports };
    };
    const named = (m: HostToGateway) => (m.t === 'preview' ? { result: { url: 'https://demo.opencomputer.app', name: 'demo', port: m.req.port } } : { result: { url: '', name: 'demo', port: 0 } });

    it('gives the gateway a virtual port, probes that, and answers the runner with its own', async () => {
      // A gateway gives each thread a name of its own.
      const { p, asked, probed, ports } = rig((m) => (m.t === 'preview' && m.sessionId !== 'cs_a' ? { result: { url: 'https://other.opencomputer.app', name: 'other', port: m.req.port } } : named(m)));
      const a = await p.request('cs_a', { t: 'preview', id: 'r1', req: { port: 5173 } }, 'aaaa');
      expect(asked).toMatchObject([{ t: 'preview', sessionId: 'cs_a', req: { port: 30000 } }]);
      expect(probed).toEqual([[30000, 'demo.opencomputer.app']]);
      expect(a).toEqual({ t: 'previewed', id: 'r1', result: { url: 'https://demo.opencomputer.app', name: 'demo', port: 5173, listening: true } });
      expect(ports.all()).toEqual([{ virtual: 30000, id: 'aaaa', port: 5173, name: 'demo' }]);
      // Another session on the same port has its own number; the same session's port keeps its own.
      await p.request('cs_b', { t: 'preview', id: 'r2', req: { port: 5173 } }, 'bbbb');
      await p.request('cs_a', { t: 'preview', id: 'r3', req: { port: 5173 } }, 'aaaa');
      expect(asked.map((m) => m.t === 'preview' && m.req.port)).toEqual([30000, 30001, 30000]);
    });

    it('unpreview: only a name of the caller\'s own sandbox; for any other the gateway is not asked and nothing is freed', async () => {
      const { p, asked, ports } = rig(named);
      await p.request('cs_a', { t: 'preview', id: 'r1', req: { port: 5173 } }, 'aaaa');
      expect(await p.request('cs_b', { t: 'unpreview', id: 'r2', req: { name: 'demo' } }, 'bbbb')).toEqual({ t: 'previewed', id: 'r2', error: 'no preview named demo in this session' });
      expect(await p.request('cs_b', { t: 'unpreview', id: 'r3', req: { name: 'never' } }, 'bbbb')).toEqual({ t: 'previewed', id: 'r3', error: 'no preview named never in this session' });
      expect(asked.map((m) => m.t)).toEqual(['preview']);
      expect(ports.all()).toHaveLength(1);
    });

    it('forget with the gateway away: the name is owed, on disk, and asked again each time the gateway is back until it answers', async () => {
      const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'sp-previews-')), 'previews.json');
      const asked: HostToGateway[] = [];
      let there = false;
      let answer: { result?: { url: string; name: string; port: number }; error?: string; outcome?: 'kept' } = { result: { url: '', name: 'demo', port: 0 } };
      const make = () => {
        const ports = previewPorts(file);
        const p = hostPreviews({ ask: (m) => there && (asked.push(m), queueMicrotask(() => p.answer(answered(m, answer))), true), tunnel: tunnel(), sandbox: { ports, run: (id) => `/run/x/sandbox/${id}` } });
        return { p, ports };
      };
      const a = make();
      a.p.forget('demo', 'cs_a');
      a.p.forget('shop', '');
      await new Promise((r) => setImmediate(r));
      expect(a.ports.owed()).toEqual([{ name: 'demo', from: 'cs_a' }, { name: 'shop', from: '' }]);
      // A host restart keeps what is owed; the gateway's welcome sends it.
      const b = make();
      expect(b.ports.owed()).toHaveLength(2);
      there = true;
      b.p.connected();
      b.p.connected(); // a second welcome while the first is unanswered asks nothing twice
      expect(asked).toMatchObject([{ t: 'preview-cleanup', name: 'demo', registered: { sessionId: 'cs_a' } }, { t: 'preview-cleanup', name: 'shop', registered: null }]);
      await new Promise((r) => setImmediate(r));
      expect(b.ports.owed()).toEqual([]);
      b.p.connected();
      expect(asked).toHaveLength(2);
      // A gateway that heard and said no is not asked again: its answer would be the same.
      answer = { outcome: 'kept' };
      b.p.forget('gone', '');
      await new Promise((r) => setImmediate(r));
      expect(b.ports.owed()).toEqual([]);
    });

    it('a removed sandbox with no record: its name is asked for with no session, and one given to another sandbox meanwhile is never asked for again', async () => {
      const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'sp-previews-')), 'previews.json');
      const asked: HostToGateway[] = [];
      let there = true;
      const make = () => {
        const ports = previewPorts(file);
        const p = hostPreviews({
          ask: (m) => there && (asked.push(m), queueMicrotask(() => p.answer(answered(m, { result: { url: 'https://demo.opencomputer.app', name: 'demo', port: 30000 } }))), true),
          tunnel: tunnel(), probe: async () => ({ listening: true }), sandbox: { ports, run: (id) => `/run/x/sandbox/${id}` },
        });
        return { p, ports };
      };
      const a = make();
      await a.p.request('cs_a', { t: 'preview', id: 'r1', req: { port: 5173, name: 'demo' } }, 'aaaa');
      // As host.ts `removed` does it: the name first, then the numbers. The gateway is away.
      there = false;
      a.p.forget('demo', '');
      a.ports.releaseAll('aaaa');
      await new Promise((r) => setImmediate(r));
      const b = make();
      expect(b.ports.owed()).toEqual([{ name: 'demo', from: '', virtual: 30000 }]);
      there = true;
      b.p.connected();
      expect(asked.at(-1)).toEqual({ t: 'preview-cleanup', id: expect.any(String), name: 'demo', registered: { port: 30000 } });
      await new Promise((r) => setImmediate(r));
      expect(b.ports.owed()).toEqual([]);
      // Owed again, then another sandbox's before the gateway is asked: it is that one's to give up.
      there = false;
      b.p.forget('demo', '');
      await new Promise((r) => setImmediate(r));
      there = true;
      await b.p.request('cs_b', { t: 'preview', id: 'r2', req: { port: 80, name: 'demo' } }, 'bbbb');
      const before = asked.length;
      b.p.connected();
      expect(asked).toHaveLength(before);
      expect(b.ports.byName('demo')).toMatchObject({ id: 'bbbb', virtual: 30001 });
    });

    it('preview: a name another sandbox holds, or is being given, is refused before the gateway is asked; its own name it may ask for again', async () => {
      const { p, asked, ports } = rig((m) => (m.t === 'preview' ? { result: { url: `https://${m.req.name ?? 'demo'}.opencomputer.app`, name: m.req.name ?? 'demo', port: m.req.port } } : { result: { url: '', name: 'demo', port: 0 } }));
      await p.request('cs_a', { t: 'preview', id: 'r1', req: { port: 5173 } }, 'aaaa');
      expect(await p.request('cs_b', { t: 'preview', id: 'r2', req: { port: 3000, name: 'demo' } }, 'bbbb')).toEqual({ t: 'previewed', id: 'r2', error: 'another session has a preview named demo; choose another name' });
      expect(asked).toHaveLength(1);
      expect(ports.all()).toEqual([{ virtual: 30000, id: 'aaaa', port: 5173, name: 'demo' }]);
      // Two sessions ask for one free name at once: the first to ask has it, whatever order the gateway would answer in.
      const [a, b] = await Promise.all([
        p.request('cs_a', { t: 'preview', id: 'r3', req: { port: 8000, name: 'shop' } }, 'aaaa'),
        p.request('cs_b', { t: 'preview', id: 'r4', req: { port: 8000, name: 'shop' } }, 'bbbb'),
      ]);
      expect(a).toMatchObject({ result: { name: 'shop' } });
      expect(b).toEqual({ t: 'previewed', id: 'r4', error: 'another session has a preview named shop; choose another name' });
      expect(asked).toHaveLength(2);
      // Its own name, on another port: the gateway is asked, and the name is the new port's alone.
      expect(await p.request('cs_a', { t: 'preview', id: 'r5', req: { port: 9000, name: 'demo' } }, 'aaaa')).toMatchObject({ result: { name: 'demo', port: 9000 } });
      expect(ports.all().filter((e) => e.name === 'demo')).toEqual([{ virtual: 30002, id: 'aaaa', port: 9000, name: 'demo' }]);
      // A request that failed holds no name.
      const refused = rig(() => ({ error: 'no' }));
      await refused.p.request('k', { t: 'preview', id: 'r1', req: { port: 1, name: 'x' } }, 'aaaa');
      expect(await refused.p.request('k', { t: 'preview', id: 'r2', req: { port: 1, name: 'x' } }, 'bbbb')).toEqual({ t: 'previewed', id: 'r2', error: 'no' });
    });

    it('never previews a port of the host: a request that names no sandbox is refused before the gateway hears of it', async () => {
      const { p, asked } = rig(named);
      expect(await p.request('k', { t: 'preview', id: 'r1', req: { port: 22 } })).toEqual({ t: 'previewed', id: 'r1', error: 'this computer previews only sessions that run in a container' });
      expect(asked).toEqual([]);
    });
  });
});
