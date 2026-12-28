// The CI overflow runner's agent, against a stand-in run.sh. `npm run test:ci-runner`
// (part of `npm run check`).

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { SIZES, confine, createAgent, noNewPrivs, parseCpuList } from './agent.mjs';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-ci-agent-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const JIT = Buffer.from('{"secret":"jit-config-for-the-test"}').toString('base64');

function fakeRunner(code) {
  const out = path.join(tmp, `args-${code}`);
  const script = path.join(tmp, `run-${code}.sh`);
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > '${out}'\nexit ${code}\n`);
  chmodSync(script, 0o755);
  return { script, out };
}

async function start(runner, onExit = () => {}, extra = {}) {
  const logs = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  const env = { OC_CI_RUNNER: runner, OC_CI_RUN_AS: '', OC_CI_EXIT_AFTER_MS: '0', OC_CI_CGROUP: path.join(tmp, 'no-cgroup'), ...extra };
  const server = createAgent(env, onExit);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const stop = () => {
    console.log = log;
    console.error = error;
    server.close();
  };
  return { url, logs, stop };
}

const post = (url, body) =>
  fetch(`${url}/job`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });

test('runs the runner once with the JIT config, then exits; never logs the config', async () => {
  const { script, out } = fakeRunner(0);
  let exited = false;
  const { url, logs, stop } = await start(script, () => (exited = true));
  try {
    assert.equal((await (await fetch(url)).json()).state, 'idle');
    const first = await post(url, { jobId: 42, size: '2x8', jitConfig: JIT });
    assert.equal(first.status, 202);
    assert.equal((await post(url, { jobId: 43, size: '2x8', jitConfig: JIT })).status, 409);
    for (let i = 0; i < 100 && !exited; i++) await sleep(20);
    assert.ok(exited, 'the agent exits after the runner does');
    assert.deepEqual(readFileSync(out, 'utf8').trim().split('\n'), ['--jitconfig', JIT]);
    const status = await (await fetch(url)).json();
    assert.equal(status.state, 'done');
    assert.equal(status.exitCode, 0);
    assert.equal(status.jobId, 42);
    assert.ok(!logs.join('\n').includes(JIT), 'the JIT config is never logged');
    assert.ok(!JSON.stringify(status).includes(JIT));
  } finally {
    stop();
  }
});

/** A stand-in cgroup v2 job cgroup, as entrypoint.sh makes it, on a 16-CPU overflow runner. */
function fakeCgroup(name, { cpuset = true, online = '0-15' } = {}) {
  const root = path.join(tmp, name);
  const dir = path.join(root, 'oc-ci');
  mkdirSync(path.join(dir, 'runner'), { recursive: true });
  for (const f of ['cgroup.procs', 'runner/cgroup.procs', 'cpu.max', 'memory.max', 'memory.swap.max']) writeFileSync(path.join(dir, f), '');
  writeFileSync(path.join(dir, 'cpu.max'), 'max 100000');
  writeFileSync(path.join(dir, 'memory.max'), 'max');
  if (cpuset) {
    writeFileSync(path.join(dir, 'cpuset.cpus'), '');
    writeFileSync(path.join(root, 'cpuset.cpus.effective'), online);
  }
  const read = (f) => readFileSync(path.join(dir, f), 'utf8').trim();
  return { dir, read };
}
