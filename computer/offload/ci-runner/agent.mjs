// The CI overflow runner's agent (work 168 PR 5): the one process the launcher talks to, on
// port 8080 through the runner's auth-tokened endpoint. It takes one job's JIT runner config
// (POST /job), runs actions/runner with it once, and exits when the runner does; the launcher
// terminates the runner when GitHub says the job completed, and AWS ends it at its maximum
// duration otherwise.
//
//   GET  /      {ok, version, state: idle|running|done, exitCode, size, confined}
//   POST /job   {jobId, size, jitConfig} -> 202; 409 once a job was taken
//
// The job runs at its label's size (2x8: 2 vCPU / 8 GB, 4x16, 8x32), not at the runner's burst
// ceiling (16 vCPU / 32 GB): before the runner starts, the agent sets the job cgroup's limits
// (entrypoint.sh made it, OC_CI_CGROUP, and put dockerd in it, with every container under it):
// cpuset.cpus to the first <vCPU> CPUs (so `nproc` says the size), cpu.max to <vCPU> CPUs of time,
// memory.max to the size's memory and no swap. The runner starts in its `runner` child. Where the
// cgroup cannot be set (no cgroup v2), the job runs unconfined and the agent says so
// (`ci_runner_unconfined`, `confined: false`); OC_CI_REQUIRE_LIMITS=1 refuses the job instead (503).
// The runner user has sudo, as on GitHub's images, so this bounds a job's use, not a hostile job.
//
// Jobs need working sudo, as on GitHub's images. Where this process has the no_new_privs flag
// (/proc/self/status NoNewPrivs: 1), sudo cannot work for a non-root user: the flag survives exec
// and cannot be cleared, so set-user-ID sudo refuses to run ("The "no new privileges" flag is
// set"). Lambda MicroVMs set it on every process, PID 1 included, even with
// additionalOsCapabilities ALL. There the runner runs as root instead (RUNNER_ALLOW_RUNASROOT=1),
// where sudo works because it needs no set-user-ID (sudo checks the flag only when euid != 0).
// That grants nothing new: user runner had passwordless sudo and the docker group, and the
// MicroVM is single-job and ephemeral. Without the flag the runner drops to OC_CI_RUN_AS as before.
//
// The JIT config is a credential: it is never logged, echoed or written to disk. It reaches the
// runner as its --jitconfig argument, as GitHub's own ephemeral runners take it.
//
// Settings (env): PORT=8080, OC_CI_RUNNER=/opt/runner/run.sh, OC_CI_RUN_AS=runner (empty: as is),
// OC_CI_EXIT_AFTER_MS=5000 (how long the final state stays readable after the runner exits),
// OC_CI_CGROUP=/sys/fs/cgroup/oc-ci (the job cgroup), OC_CI_REQUIRE_LIMITS (1: no job unconfined),
// OC_CI_PROC_STATUS=/proc/self/status (where the no_new_privs flag is read; tests point it elsewhere).

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const AGENT_VERSION = '3';
const MAX_BODY = 32 * 1024;
const CPU_PERIOD_US = 100_000;

/** Runner sizes, `<vCPU>x<GB>` (the router's CalvinCiSize). */
export const SIZES = {
  '2x8': { vcpu: 2, memoryGiB: 8 },
  '4x16': { vcpu: 4, memoryGiB: 16 },
  '8x32': { vcpu: 8, memoryGiB: 32 },
};

/** `0-3,8,10-11` -> [0, 1, 2, 3, 8, 10, 11]. */
export function parseCpuList(list) {
  const cpus = [];
  for (const part of String(list).trim().split(',').filter(Boolean)) {
    const [a, b] = part.split('-').map(Number);
    if (!Number.isInteger(a)) continue;
    for (let c = a; c <= (Number.isInteger(b) ? b : a); c++) cpus.push(c);
  }
  return cpus;
}

/**
 * Sets the job cgroup's limits to the size. Answers {confined, cpus?, error?}; never throws.
 * cpuset is best effort (a runner with fewer online CPUs than the size keeps cpu.max alone);
 * cpu.max and memory.max are the bound.
 */
export function confine(size, dir) {
  const spec = SIZES[size];
  if (!spec) return { confined: false, error: `unknown size ${size}` };
  if (!existsSync(path.join(dir, 'cgroup.procs')) || !existsSync(path.join(dir, 'runner', 'cgroup.procs'))) {
    return { confined: false, error: 'no job cgroup' };
  }
  try {
    let cpus;
    const effective = [path.join(dir, 'cpuset.cpus.effective'), path.join(path.dirname(dir), 'cpuset.cpus.effective')].find(existsSync);
    if (existsSync(path.join(dir, 'cpuset.cpus')) && effective) {
      const online = parseCpuList(readFileSync(effective, 'utf8'));
      if (online.length >= spec.vcpu) {
        cpus = online.slice(0, spec.vcpu).join(',');
        writeFileSync(path.join(dir, 'cpuset.cpus'), cpus);
      }
    }
    writeFileSync(path.join(dir, 'cpu.max'), `${spec.vcpu * CPU_PERIOD_US} ${CPU_PERIOD_US}`);
    writeFileSync(path.join(dir, 'memory.max'), String(spec.memoryGiB * 1024 ** 3));
    if (existsSync(path.join(dir, 'memory.swap.max'))) writeFileSync(path.join(dir, 'memory.swap.max'), '0');
    return { confined: true, ...(cpus ? { cpus } : {}) };
  } catch (e) {
    return { confined: false, error: e?.code ?? 'error' };
  }
}

/** Whether the process whose status file this is has no_new_privs set; false when unreadable. */
export function noNewPrivs(statusFile = '/proc/self/status') {
  try {
    return /^NoNewPrivs:\s*1\s*$/m.test(readFileSync(statusFile, 'utf8'));
  } catch {
    return false;
  }
}

export function createAgent(env = process.env, exit = (code) => process.exit(code)) {
  const runner = env.OC_CI_RUNNER || '/opt/runner/run.sh';
  // Under no_new_privs, a dropped user could never sudo: the runner stays root (see above).
  const nnp = noNewPrivs(env.OC_CI_PROC_STATUS || '/proc/self/status');
  const runAs = nnp ? '' : (env.OC_CI_RUN_AS ?? 'runner');
  const exitAfter = Number(env.OC_CI_EXIT_AFTER_MS ?? 5000);
  const cgroup = env.OC_CI_CGROUP || '/sys/fs/cgroup/oc-ci';
  const requireLimits = env.OC_CI_REQUIRE_LIMITS === '1';
  const state = { state: 'idle', jobId: null, exitCode: null, size: null, confined: null };

  function start(jobId, size, jitConfig, limits) {
    const args = ['--jitconfig', jitConfig];
    let [cmd, argv] = runAs ? ['runuser', ['-u', runAs, '--', runner, ...args]] : [runner, args];
    // Into the job cgroup's `runner` child before exec, so the runner and all it starts are confined.
    if (limits.confined) [cmd, argv] = ['/bin/sh', ['-c', 'echo $$ > "$0" && exec "$@"', path.join(cgroup, 'runner', 'cgroup.procs'), cmd, ...argv]];
    // Not dropping: the runner runs as this process's user (root on an overflow runner), which
    // actions/runner refuses without RUNNER_ALLOW_RUNASROOT, and HOME is that user's.
    const runEnv = runAs ? { RUNNER_ALLOW_RUNASROOT: '' } : { RUNNER_ALLOW_RUNASROOT: '1', HOME: os.userInfo().homedir };
    const child = spawn(cmd, argv, { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...runEnv } });
    Object.assign(state, { state: 'running', jobId, size, confined: limits.confined });
    const user = runAs || os.userInfo().username;
    console.log(JSON.stringify({ event: 'ci_runner_started', jobId, size, confined: limits.confined, user, noNewPrivs: nnp, ...(limits.cpus ? { cpus: limits.cpus } : {}) }));
    const done = (code) => {
      if (state.state === 'done') return;
      Object.assign(state, { state: 'done', exitCode: code });
      console.log(JSON.stringify({ event: 'ci_runner_exited', jobId, exitCode: code }));
      setTimeout(() => exit(0), exitAfter).unref?.();
    };
    child.on('exit', (code, signal) => done(code ?? (signal ? 128 : 1)));
    child.on('error', (e) => {
      console.error(JSON.stringify({ event: 'ci_runner_spawn_failed', jobId, error: e.code ?? 'error' }));
      done(127);
    });
  }

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  return http.createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && path === '/') return send(res, 200, { ok: true, version: AGENT_VERSION, ...state });
    if (req.method !== 'POST' || path !== '/job') return send(res, 404, { error: 'not found' });
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      if (state.state !== 'idle') return send(res, 409, { error: 'a job was already taken', jobId: state.jobId });
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(res, 400, { error: 'bad json' });
      }
      const { jobId, size, jitConfig } = body ?? {};
      if (!Number.isSafeInteger(jobId) || !Object.hasOwn(SIZES, size) || typeof jitConfig !== 'string' || !/^[A-Za-z0-9+/=]{16,16384}$/.test(jitConfig)) {
        return send(res, 400, { error: 'jobId (integer), size (2x8, 4x16, 8x32) and jitConfig (base64) required' });
      }
      const limits = confine(size, cgroup);
      if (!limits.confined) {
        console.error(JSON.stringify({ event: 'ci_runner_unconfined', jobId, size, error: limits.error, refused: requireLimits }));
        // 503: the launcher retries, then gives up and ends the runner.
        if (requireLimits) return send(res, 503, { error: 'the job cannot be confined to its size' });
      }
      start(jobId, size, jitConfig, limits);
      send(res, 202, { ok: true, jobId, size, confined: limits.confined });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8080);
  createAgent().listen(port, '0.0.0.0', () => console.log(`oc-ci runner agent ${AGENT_VERSION} listening on :${port}`));
}
