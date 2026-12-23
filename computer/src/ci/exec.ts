// Running a command for the oc-ci service (work 168). The one place that
// spawns; everything else takes an `Exec`, so tests pass a fake.

import { execFile } from 'node:child_process';
import type { Command } from './commands.js';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Exec = (c: Command, timeoutMs?: number) => Promise<ExecResult>;

export const exec: Exec = (c, timeoutMs = 60_000) =>
  new Promise((resolve) => {
    execFile(c.cmd, c.args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')) });
    });
  });

/** Run `c`; throw with its stderr when it fails. */
export async function run(x: Exec, c: Command, timeoutMs?: number): Promise<string> {
  const r = await x(c, timeoutMs);
  if (r.code !== 0) throw new Error(`${[c.cmd, ...c.args.slice(0, 3)].join(' ')}: exit ${r.code}: ${r.stderr.trim().slice(0, 500)}`);
  return r.stdout;
}
