// Fakes for the oc-ci tests: an Exec that records commands, a guest agent.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Command } from './commands.js';
import { type CiConfig, loadCiConfig } from './config.js';
import type { Exec, ExecResult } from './exec.js';
import type { Golden } from './golden.js';
import type { GuestConn, GuestMsg } from './guest.js';
import type { Logger } from './log.js';

export async function tmpConfig(env: Record<string, string> = {}): Promise<CiConfig> {
  const root = await mkdtemp(path.join(tmpdir(), 'oc-ci-'));
  return loadCiConfig({ OC_CI_ROOT: root, OC_CI_SHM: path.join(root, 'shm'), ...env }).config;
}

export function fakeExec(answer: (line: string) => Partial<ExecResult> | undefined = () => undefined) {
  const lines: string[] = [];
  const exec: Exec = async (c: Command) => {
    const line = [c.cmd, ...c.args].join(' ');
    lines.push(line);
    return { code: 0, stdout: '', stderr: '', ...answer(line) };
  };
  return { exec, lines };
}

export const golden = (root: string, meta: Partial<Golden['meta']> = {}): Golden => ({
  name: 'g1',
  dir: `${root}/golden/g1`,
  disk: `${root}/golden/g1/disk.qcow2`,
  snapshot: `${root}/golden/g1/snapshot`,
  meta: { name: 'g1', cpus: 2, memoryMiB: 8192, ...meta },
});

/** A guest agent: answers prep, and run with `script` (lines, then an exit code). */
export class FakeGuest {
  sent: Record<string, unknown>[] = [];
  closed = false;
  private queue: (GuestMsg | undefined)[] = [];
  private waiter?: (m: GuestMsg | undefined) => void;
  constructor(private readonly script: { prep?: GuestMsg; run?: (GuestMsg | 'hang' | 'close')[] } = {}) {}

  conn(): GuestConn {
    return this as unknown as GuestConn;
  }

  send(m: Record<string, unknown>) {
    this.sent.push(m);
    if (m.op === 'prep') this.push(this.script.prep ?? { t: 'prepped' });
    if (m.op === 'run' || m.op === 'reject') {
      for (const x of this.script.run ?? [{ t: 'exit', code: 0 }]) {
        if (x === 'close') this.close();
        else if (x !== 'hang') this.push(x);
      }
    }
  }

  private push(m: GuestMsg | undefined) {
    const w = this.waiter;
    this.waiter = undefined;
    if (w) w(m);
    else this.queue.push(m);
  }

  next(timeoutMs: number): Promise<GuestMsg | undefined> {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('the guest said nothing')), timeoutMs);
      this.waiter = (m) => (clearTimeout(t), resolve(m));
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.push(undefined);
  }
}

export function memLog() {
  const events: { level: string; event: string; fields?: Record<string, unknown> }[] = [];
  const log: Logger = (level, event, fields) => events.push({ level, event, fields });
  return { log, events };
}
