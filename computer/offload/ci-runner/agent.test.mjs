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

test('reports the runner failing, and a runner that cannot start', async () => {
  const failing = fakeRunner(3);
  let exited = false;
  let agent = await start(failing.script, () => (exited = true));
  try {
    assert.equal((await post(agent.url, { jobId: 1, size: '2x8', jitConfig: JIT })).status, 202);
    for (let i = 0; i < 100 && !exited; i++) await sleep(20);
    assert.equal((await (await fetch(agent.url)).json()).exitCode, 3);
  } finally {
    agent.stop();
  }
  exited = false;
  agent = await start(path.join(tmp, 'missing.sh'), () => (exited = true));
  try {
    assert.equal((await post(agent.url, { jobId: 2, size: '2x8', jitConfig: JIT })).status, 202);
    for (let i = 0; i < 100 && !exited; i++) await sleep(20);
    assert.equal((await (await fetch(agent.url)).json()).exitCode, 127);
  } finally {
    agent.stop();
  }
});

test('refuses bad requests without taking the job', async () => {
  const { script } = fakeRunner(0);
  const { url, stop } = await start(script);
  try {
    assert.equal((await post(url, 'not json')).status, 400);
    assert.equal((await post(url, { jobId: '42', size: '2x8', jitConfig: JIT })).status, 400);
    assert.equal((await post(url, { jobId: 42, jitConfig: JIT })).status, 400, 'the size is required');
    assert.equal((await post(url, { jobId: 42, size: '16x64', jitConfig: JIT })).status, 400);
    assert.equal((await post(url, { jobId: 42, jitConfig: 'has spaces; rm -rf /' })).status, 400);
    assert.equal((await fetch(`${url}/other`)).status, 404);
    assert.equal((await (await fetch(url)).json()).state, 'idle');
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

test('confines the job cgroup to each label size', () => {
  const GiB = 1024 ** 3;
  for (const [size, cpus, max, mem] of [
    ['2x8', '0,1', '200000 100000', 8 * GiB],
    ['4x16', '0,1,2,3', '400000 100000', 16 * GiB],
    ['8x32', '0,1,2,3,4,5,6,7', '800000 100000', 32 * GiB],
  ]) {
    const cg = fakeCgroup(`cg-${size}`);
    assert.deepEqual(confine(size, cg.dir), { confined: true, cpus });
    assert.equal(cg.read('cpuset.cpus'), cpus);
    assert.equal(cg.read('cpu.max'), max);
    assert.equal(cg.read('memory.max'), String(mem));
    assert.equal(cg.read('memory.swap.max'), '0');
    assert.equal(SIZES[size].vcpu * 100000, Number(max.split(' ')[0]));
  }
});

test('keeps cpu.max and memory.max where cpuset cannot hold the size; unconfined without the cgroup', () => {
  const few = fakeCgroup('cg-few', { online: '0-3' });
  assert.deepEqual(confine('8x32', few.dir), { confined: true });
  assert.equal(few.read('cpu.max'), '800000 100000');
  const nocpuset = fakeCgroup('cg-nocpuset', { cpuset: false });
  assert.deepEqual(confine('2x8', nocpuset.dir), { confined: true });
  assert.equal(nocpuset.read('memory.max'), String(8 * 1024 ** 3));
  assert.equal(confine('2x8', path.join(tmp, 'absent')).confined, false);
  assert.equal(confine('3x9', few.dir).confined, false);
  assert.deepEqual(parseCpuList('0-2,5,7-8\n'), [0, 1, 2, 5, 7, 8]);
});

test('starts the runner inside the job cgroup at the size it was given', async () => {
  const { script, out } = fakeRunner(5);
  const cg = fakeCgroup('cg-agent');
  let exited = false;
  const agent = await start(script, () => (exited = true), { OC_CI_CGROUP: cg.dir });
  try {
    const res = await post(agent.url, { jobId: 7, size: '4x16', jitConfig: JIT });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { ok: true, jobId: 7, size: '4x16', confined: true });
    for (let i = 0; i < 100 && !exited; i++) await sleep(20);
    assert.equal(cg.read('cpu.max'), '400000 100000');
    assert.equal(cg.read('memory.max'), String(16 * 1024 ** 3));
    // The runner's shell wrote its pid into the runner cgroup before exec'ing the runner.
    assert.match(cg.read('runner/cgroup.procs'), /^\d+$/);
    assert.deepEqual(readFileSync(out, 'utf8').trim().split('\n'), ['--jitconfig', JIT]);
    const status = await (await fetch(agent.url)).json();
    assert.equal(status.confined, true);
    assert.equal(status.size, '4x16');
    assert.equal(status.exitCode, 5);
    assert.ok(!agent.logs.join('\n').includes(JIT));
  } finally {
    agent.stop();
  }
});

test('OC_CI_REQUIRE_LIMITS refuses a job it cannot confine; otherwise it runs, and says so', async () => {
  const { script } = fakeRunner(0);
  const strict = await start(script, () => {}, { OC_CI_REQUIRE_LIMITS: '1' });
  try {
    assert.equal((await post(strict.url, { jobId: 8, size: '2x8', jitConfig: JIT })).status, 503);
    assert.equal((await (await fetch(strict.url)).json()).state, 'idle');
    assert.ok(strict.logs.some((l) => l.includes('ci_runner_unconfined')));
  } finally {
    strict.stop();
  }
  let exited = false;
  const lax = await start(script, () => (exited = true));
  try {
    const res = await post(lax.url, { jobId: 9, size: '2x8', jitConfig: JIT });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).confined, false);
    for (let i = 0; i < 100 && !exited; i++) await sleep(20);
    assert.ok(existsSync(script));
  } finally {
    lax.stop();
  }
});

test('reads the no_new_privs flag from a status file', () => {
  const status = (v) => {
    const f = path.join(tmp, `status-${v}`);
    writeFileSync(f, `Name:\tnode\nUid:\t0\t0\t0\t0\nNoNewPrivs:\t${v}\nSeccomp:\t0\n`);
    return f;
  };
  assert.equal(noNewPrivs(status(1)), true);
  assert.equal(noNewPrivs(status(0)), false);
  assert.equal(noNewPrivs(path.join(tmp, 'no-such-status')), false);
});

test('under no_new_privs the runner is not dropped to a user who could never sudo', async () => {
  // A runner that records who it runs as and the runner's root switch.
  const out = path.join(tmp, 'nnp-env');
  const script = path.join(tmp, 'run-nnp.sh');
  writeFileSync(script, `#!/bin/sh\n{ id -u; echo "allow=$RUNNER_ALLOW_RUNASROOT"; echo "home=$HOME"; } > '${out}'\n`);
  chmodSync(script, 0o755);
  const statusFile = path.join(tmp, 'status-nnp');
  writeFileSync(statusFile, 'Name:\tnode\nNoNewPrivs:\t1\n');
  let exited = false;
  // OC_CI_RUN_AS names a user that does not exist: runuser would fail, so the job ran only if it was not used.
  const agent = await start(script, () => (exited = true), { OC_CI_RUN_AS: 'oc-ci-no-such-user', OC_CI_PROC_STATUS: statusFile });
  try {
    assert.equal((await post(agent.url, { jobId: 11, size: '2x8', jitConfig: JIT })).status, 202);
    for (let i = 0; i < 100 && !exited; i++) await sleep(20);
    assert.deepEqual(readFileSync(out, 'utf8').trim().split('\n'), [String(process.getuid()), 'allow=1', `home=${os.userInfo().homedir}`]);
    assert.equal((await (await fetch(agent.url)).json()).exitCode, 0);
    const started = JSON.parse(agent.logs.find((l) => l.includes('ci_runner_started')));
    assert.equal(started.noNewPrivs, true);
    assert.equal(started.user, os.userInfo().username);
  } finally {
    agent.stop();
  }
});

test('without no_new_privs the runner drops to OC_CI_RUN_AS through runuser', async () => {
  const { script } = fakeRunner(0);
  const statusFile = path.join(tmp, 'status-plain');
  writeFileSync(statusFile, 'Name:\tnode\nNoNewPrivs:\t0\n');
  let exited = false;
  const agent = await start(script, () => (exited = true), { OC_CI_RUN_AS: 'oc-ci-no-such-user', OC_CI_PROC_STATUS: statusFile });
  try {
    assert.equal((await post(agent.url, { jobId: 12, size: '2x8', jitConfig: JIT })).status, 202);
    for (let i = 0; i < 100 && !exited; i++) await sleep(20);
    // runuser for a user that does not exist (or that a non-root test may not switch to) fails.
    assert.notEqual((await (await fetch(agent.url)).json()).exitCode, 0);
    const started = JSON.parse(agent.logs.find((l) => l.includes('ci_runner_started')));
    assert.equal(started.user, 'oc-ci-no-such-user');
    assert.equal(started.noNewPrivs, false);
  } finally {
    agent.stop();
  }
});
