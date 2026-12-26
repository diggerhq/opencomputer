// Runs the real agent as a child process against a local stand-in for S3
// presigned URLs. `npm run test:offload` (part of `npm run check`).

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const AGENT = path.join(import.meta.dirname, 'agent.mjs');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-agent-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- fake S3: GET /src.tgz, PUT /put/<key> (stored), PUT /deny/<key> (403)
const stored = new Map();
let srcTgz;
let s3;
let s3Url;
let agent;
let agentUrl;

before(async () => {
  const src = path.join(tmp, 'srcdir');
  mkdirSync(src);
  writeFileSync(path.join(src, 'hello.txt'), 'hello from the source\n');
  srcTgz = path.join(tmp, 'src.tgz');
  execFileSync('tar', ['-czf', srcTgz, '-C', src, '.']);

  s3 = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.method === 'GET' && req.url === '/src.tgz') return res.end(readFileSync(srcTgz));
    if (req.method === 'PUT' && req.url.startsWith('/put/')) {
      assert.ok(req.headers['content-length'], 'PUT must carry Content-Length');
      stored.set(req.url.slice(5), Buffer.concat(chunks));
      return res.end();
    }
    res.writeHead(req.url.startsWith('/deny/') ? 403 : 404).end();
  });
  await new Promise((r) => s3.listen(0, '127.0.0.1', r));
  s3Url = `http://127.0.0.1:${s3.address().port}`;

  const work = path.join(tmp, 'work');
  mkdirSync(work);
  agent = spawn(process.execPath, [AGENT], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', OC_WORK_ROOT: work, OC_KILL_GRACE_MS: '500', OC_UPLOAD_PATIENCE_MS: '15000' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const port = await new Promise((resolve, reject) => {
    agent.stdout.on('data', (c) => {
      const m = /listening on :(\d+)/.exec(String(c));
      if (m) resolve(m[1]);
    });
    agent.on('exit', (code) => reject(new Error(`agent exited ${code}`)));
  });
  agentUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  agent?.kill('SIGTERM');
  await new Promise((r) => s3?.close(r));
  rmSync(tmp, { recursive: true, force: true });
});

async function call(method, p, body) {
  const res = await fetch(agentUrl + p, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

let n = 0;
function job(over = {}) {
  const id = `job-${++n}`;
  return {
    id,
    cmd: 'true',
    srcUrl: `${s3Url}/src.tgz`,
    outUrl: `${s3Url}/put/${id}.out`,
    logUrl: `${s3Url}/put/${id}.log`,
    artifacts: [],
    timeoutSec: 60,
    ...over,
  };
}

async function waitFor(id, states, ms = 15000) {
  const until = Date.now() + ms;
  for (;;) {
    const { json } = await call('GET', `/jobs/${id}`);
    if (states.includes(json.state)) return json;
    if (Date.now() > until) throw new Error(`job ${id} stuck in ${json.state}: ${JSON.stringify(json)}`);
    await sleep(50);
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a failing build is failed with its exit code, its log uploaded, and no artifact', async () => {
  const j = job({ cmd: 'echo boom; exit 3', artifacts: ['nothing'] });
  await call('POST', '/jobs', j);
  const s = await waitFor(j.id, ['done', 'failed']);
  assert.equal(s.state, 'failed');
  assert.equal(s.exitCode, 3);
  assert.match(stored.get(`${j.id}.log`).toString(), /boom/);
  assert.equal(stored.has(`${j.id}.out`), false);
});
