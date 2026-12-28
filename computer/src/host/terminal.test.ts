import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTerminals, type Terminals } from './terminal.js';

let dir: string;
let terms: Terminals;
const env = process.env;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'term-'));
  terms = createTerminals({ dir, launch: 'detached', path: env.PATH });
});
afterEach(async () => {
  await terms.closeAll();
  rmSync(dir, { recursive: true, force: true });
});

const connect = (p: string) =>
  new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect(p, () => resolve(s));
    s.once('error', reject);
  });

function collect(s: net.Socket) {
  const got = { text: '', ended: false };
  s.on('data', (d: Buffer) => (got.text += d.toString('utf8')));
  s.on('end', () => (got.ended = true));
  return got;
}

async function until(fn: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

type Opened = { terminalId: string; socket: string; stderrSocket: string | null };
const exits: { id: string; code: number | null; signal: string | null }[] = [];
const onExit = (id: string, code: number | null, signal: string | null) => exits.push({ id, code, signal });

describe('terminals (real PTY)', () => {
  it('carries input, resize, and starts in cwd with a fixed environment', async () => {
    process.env.SP_SECRET_FOR_TEST = 'leak';
    // A shell command line, not a template: the shell expands these.
    const command = ['read a; stty size; pwd; echo "S=$', '{SP_SECRET_FOR_TEST:-none} T=$TERM"; read b'].join('');
    const r = (await terms.open({ sessionId: 'cs_a', cwd: dir, cols: 80, rows: 24, tty: true, command }, onExit)) as Opened;
    delete process.env.SP_SECRET_FOR_TEST;
    const s = await connect(r.socket);
    const out = collect(s);
    terms.resize(r.terminalId, 120, 40);
    await new Promise((res) => setTimeout(res, 100));
    s.write('go\n');
    await until(() => out.text.includes('T='));
    expect(out.text).toContain('40 120');
    expect(out.text).toContain(dir);
    expect(out.text).toContain('S=none T=xterm-256color');
    s.write('x\n');
    await until(() => out.ended);
  });
});

describe('terminals in containers (work 103, C13)', () => {
  it('on a podman host, an open that names no sandbox starts nothing', async () => {
    const podman = createTerminals({ dir: path.join(dir, 'p'), launch: 'podman' });
    podman.prewarm(); // no helper ahead either: it would be a process outside every container
    const r = await podman.open({ sessionId: 'cs_a', cwd: dir, cols: 80, rows: 24, tty: true }, onExit);
    expect('error' in r && [r.error.code, r.error.status]).toEqual(['unavailable', 503]);
    expect(podman.count('cs_a')).toBe(0);
    await podman.closeAll();
  });
});
