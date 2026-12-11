// The CI overflow runner's agent (work 168 PR 5): the one process the launcher talks to, on
// port 8080 through the MicroVM's auth-tokened endpoint. It takes one job's JIT runner config
// (POST /job), runs actions/runner with it once, and exits when the runner does; the launcher
// terminates the MicroVM when GitHub says the job completed, and AWS ends it at its maximum
// duration otherwise.
//
//   GET  /      {ok, version, state: idle|running|done, exitCode}
//   POST /job   {jobId, jitConfig} -> 202; 409 once a job was taken
//
// The JIT config is a credential: it is never logged, echoed or written to disk. It reaches the
// runner as its --jitconfig argument, as GitHub's own ephemeral runners take it.
//
// Settings (env): PORT=8080, OC_CI_RUNNER=/opt/runner/run.sh, OC_CI_RUN_AS=runner (empty: as is),
// OC_CI_EXIT_AFTER_MS=5000 (how long the final state stays readable after the runner exits).

import { spawn } from 'node:child_process';
import http from 'node:http';

export const AGENT_VERSION = '1';
const MAX_BODY = 32 * 1024;

export function createAgent(env = process.env, exit = (code) => process.exit(code)) {
  const runner = env.OC_CI_RUNNER || '/opt/runner/run.sh';
  const runAs = env.OC_CI_RUN_AS ?? 'runner';
  const exitAfter = Number(env.OC_CI_EXIT_AFTER_MS ?? 5000);
  const state = { state: 'idle', jobId: null, exitCode: null };

  function start(jobId, jitConfig) {
    const args = ['--jitconfig', jitConfig];
    const [cmd, argv] = runAs ? ['runuser', ['-u', runAs, '--', runner, ...args]] : [runner, args];
    const child = spawn(cmd, argv, { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, RUNNER_ALLOW_RUNASROOT: '' } });
    Object.assign(state, { state: 'running', jobId });
    console.log(JSON.stringify({ event: 'ci_runner_started', jobId }));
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
      const { jobId, jitConfig } = body ?? {};
      if (!Number.isSafeInteger(jobId) || typeof jitConfig !== 'string' || !/^[A-Za-z0-9+/=]{16,16384}$/.test(jitConfig)) {
        return send(res, 400, { error: 'jobId (integer) and jitConfig (base64) required' });
      }
      start(jobId, jitConfig);
      send(res, 202, { ok: true, jobId });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8080);
  createAgent().listen(port, '0.0.0.0', () => console.log(`oc-ci runner agent ${AGENT_VERSION} listening on :${port}`));
}
