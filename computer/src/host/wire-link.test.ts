import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lines } from '../ipc.js';
import { createTerminals } from './terminal.js';
import { serveWireLink, type WireLink, type WireLinkHooks } from './wire-link.js';
import { createWorkspaceFiles } from './workspace-files.js';

let root: string;
let link: WireLink;
let fork: string;
const recorded: [string, string, unknown][] = [];
const counts: [string, number][] = [];

const hooks: WireLinkHooks = {
  where: (sid) => (sid === 'cs_a' ? { socket: '/x/api.sock', token: 't', writer: 'host', epoch: 1 } : undefined),
  workspace: (sid) =>
    sid === 'cs_a' ? { forkPath: fork, owner: 'usr_owner' }
    : sid === 'cs_stopped' ? { forkPath: fork, owner: 'usr_owner', sandbox: { id: '0123456789abcdef', person: 'U1', workspace: fork, running: false } }
    : undefined,
  known: (sid) => sid === 'cs_a' || sid === 'cs_stopped' || sid === 'cs_unplaced',
  record: async (sid, type, data) => {
    recorded.push([sid, type, data]);
    return 42;
  },
  terminalsChanged: (sid, n) => counts.push([sid, n]),
};

beforeEach(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), 'wirelink-'));
  fork = path.join(root, 'fork');
  mkdirSync(fork);
  writeFileSync(path.join(fork, 'hello.txt'), 'hi there');
  const dir = path.join(root, 'wire');
  link = await serveWireLink(hooks, {
    dir,
    terminals: createTerminals({ dir: path.join(dir, 'terminals'), launch: 'detached' }),
    files: createWorkspaceFiles({ dir: path.join(root, 'files-scratch') }),
  });
  recorded.length = 0;
  counts.length = 0;
});
afterEach(async () => {
  await link.close();
  rmSync(root, { recursive: true, force: true });
});

/** A frame the fake relay read: JSON from the host, read loosely (the test edge). */
// biome-ignore lint/suspicious/noExplicitAny: parsed frames at the test edge
type Frame = any;

/** A fake relay on wire.sock. */
async function relay() {
  const sock = net.connect(link.socket);
  await new Promise((r) => sock.once('connect', r));
  const got: Frame[] = [];
  lines(sock, (m) => got.push(m));
  const send = (m: object) => sock.write(`${JSON.stringify(m)}\n`);
  const next = async (pred: (m: Frame) => boolean, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const i = got.findIndex(pred);
      if (i >= 0) return got.splice(i, 1)[0];
      if (Date.now() > end) throw new Error(`no frame; have ${JSON.stringify(got)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return { sock, send, next, got };
}

describe('wire link', () => {
  it('is reachable by its group only, and answers hello with the full state', async () => {
    expect(statSync(link.socket).mode & 0o777).toBe(0o660);
    expect(statSync(path.dirname(link.socket)).mode & 0o777).toBe(0o710);
    link.setKey('k1');
    link.setAdmins(['usr_admin']);
    link.setAccess({ sessionId: 'cs_a', owner: 'usr_owner', members: null });
    const r = await relay();
    r.send({ t: 'hello', version: 'test' });
    expect(await r.next((m) => m.t === 'welcome')).toEqual({ t: 'welcome', key: 'k1', admins: ['usr_admin'], access: [{ sessionId: 'cs_a', owner: 'usr_owner', members: null }] });
    r.sock.destroy();
    // A call before hello closes the socket, unanswered.
    const early = await relay();
    early.send({ t: 'where', id: 'w0', sessionId: 'cs_a' });
    await new Promise((res) => early.sock.once('close', res));
    expect(early.got).toEqual([]);
  });

  it('pushes access, revocations and moves, and answers where', async () => {
    const r = await relay();
    r.send({ t: 'hello', version: 'test' });
    await r.next((m) => m.t === 'welcome');
    link.setAccess({ sessionId: 'cs_a', owner: 'usr_owner', members: ['usr_b'] });
    link.revoked('ak_1');
    link.moved('cs_a');
    await r.next((m) => m.t === 'access' && m.access.members[0] === 'usr_b');
    await r.next((m) => m.t === 'revoked' && m.keyId === 'ak_1');
    await r.next((m) => m.t === 'moved' && m.sessionId === 'cs_a');
    r.send({ t: 'where', id: 'w1', sessionId: 'cs_a' });
    r.send({ t: 'where', id: 'w2', sessionId: 'cs_zz' });
    expect((await r.next((m) => m.id === 'w1')).result.writer).toBe('host');
    expect((await r.next((m) => m.id === 'w2')).error.code).toBe('session_not_found');
    r.sock.destroy();
  });

  it('lets in the owner and a listed person; an admin gets no terminal by role, even in an org-wide session', async () => {
    const r = await relay();
    r.send({ t: 'hello', version: 'test' });
    await r.next((m) => m.t === 'welcome');
    link.setAdmins(['usr_admin']);
    const open = async (id: string, member: string) => {
      r.send({ t: 'terminal.open', id, sessionId: 'cs_a', member, cols: 80, rows: 24, tty: true, command: 'sleep 30' });
      const m = await r.next((f) => f.id === id);
      if (m.result) r.send({ t: 'terminal.close', id: `${id}c`, terminalId: m.result.terminalId });
      return m.error?.reason ?? 'opened';
    };
    // No access list yet: only the owner.
    expect(await open('n', 'usr_admin')).toBe('terminal_owner_only');
    link.setAccess({ sessionId: 'cs_a', owner: 'usr_owner', members: [] });
    expect(await open('o1', 'usr_admin')).toBe('terminal_owner_only');
    expect(await open('o2', 'usr_owner')).toBe('opened');
    link.setAccess({ sessionId: 'cs_a', owner: 'usr_owner', members: ['usr_pat'] });
    expect(await open('p1', 'usr_pat')).toBe('opened');
    expect(await open('p2', 'usr_admin')).toBe('terminal_owner_only');
    link.setAccess({ sessionId: 'cs_a', owner: 'usr_owner', members: null });
    expect(await open('g1', 'usr_admin')).toBe('terminal_owner_only');
    expect(await open('g3', 'usr_owner')).toBe('opened');
    expect(await open('g2', 'usr_pat')).toBe('terminal_owner_only');
    r.sock.destroy();
  });
});
