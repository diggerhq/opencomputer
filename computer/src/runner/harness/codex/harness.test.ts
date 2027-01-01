// The Codex harness against a fake `codex app-server` (testdata/fake-codex.mjs)
// replaying JSON-RPC transcripts recorded from Codex 0.163.0.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Effect, Exit, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { close, type GateDecision, type HarnessEvent, type Running, type StartSpec } from '../types.js';
import { codexKind } from './index.js';
import type { Wire } from './app-server.js';

const FAKE = path.join(import.meta.dirname, 'testdata', 'fake-codex.mjs');
const transcript = (name: string) => path.join(import.meta.dirname, 'testdata', `${name}.jsonl`);

let dir: string;
let runs: Running[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'codex-harness-'));
  // The proxy's socket must exist; the loopback connects to it only per request.
  writeFileSync(path.join(dir, 'model.sock'), '');
});
afterEach(() => {
  for (const r of runs) close(r);
  runs = [];
  rmSync(dir, { recursive: true, force: true });
});

interface Started {
  run: Running;
  events: HarnessEvent[];
  /** The stream's end: undefined while it runs, else its exit. */
  end: () => Exit.Exit<void, unknown> | undefined;
  /** Every message the fake received, after its first line (the environment it saw). */
  received: () => Wire[];
  seen: () => Wire;
  until(p: (e: HarnessEvent) => boolean): Promise<void>;
}

/** The fake, behind a launcher that sets its own variables: the child gets only CHILD_ENV of the runner's (config.ts). */
function launcher(vars: Record<string, string>) {
  const bin = path.join(dir, 'codex-bin');
  const exports = Object.entries(vars).map(([k, v]) => `export ${k}=${JSON.stringify(v)}\n`).join('');
  writeFileSync(bin, `#!/bin/sh\n${exports}exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function start(name: string, spec: Partial<StartSpec> = {}, env: Record<string, string> = {}, gate?: StartSpec['gate']): Started {
  const logFile = env.FAKE_CODEX_LOG ?? path.join(dir, 'fake.log');
  const kind = codexKind(
    {
      bin: launcher({ FAKE_CODEX_TRANSCRIPT: transcript(name), FAKE_CODEX_LOG: logFile, ...env }),
      endpoint: () => ({ unixSocket: path.join(dir, 'model.sock'), placeholder: 'ssh-placeholder' }),
      root: path.join(dir, 'codex'),
      peerCheck: false,
      env: {
        ...process.env,
        OPENAI_API_KEY: 'sk-must-not-pass',
        SLACK_BOT_TOKEN: 'xoxb-no',
        SP_TOKEN_SOCKET: '/run/x/token.sock',
        SP_FILES_SOCKET: '/run/x/r1.files',
        GIT_COMMITTER_NAME: 'Computer',
      },
      envFile: path.join(dir, 'env.sh'),
      defaults: ['gpt-6.1-sol', 'claude-opus-5-5'],
      version: '9.9.9',
    },
    'T1-C1-1.2',
  );
  const run = kind.start({
    cwd: dir,
    mode: 'default',
    model: 'gpt-6.1-sol',
    effort: 'medium',
    speed: 'fast',
    gate: gate ?? (async (): Promise<GateDecision> => ({ behavior: 'deny', message: 'no' })),
    tools: {
      cwd: () => dir,
      hooks: { work: { api: { call: async () => Promise.reject(new Error('offline')) }, session: () => ({ id: 'cs_0000000000000001' }), role: () => null } },
      sendFile: (async () => ({ ok: true })) as Wire,
      postCard: (async () => ({ ok: true })) as Wire,
      remind: async () => undefined,
    },
    ...spec,
  });
  runs.push(run);
  const events: HarnessEvent[] = [];
  let exit: Exit.Exit<void, unknown> | undefined;
  const waiters: (() => void)[] = [];
  Effect.runPromiseExit(
    Stream.runForEach(run.harness.events, (e) =>
      Effect.sync(() => {
        events.push(e);
        for (const w of waiters.splice(0)) w();
      }),
    ),
  ).then((x) => {
    exit = x;
    for (const w of waiters.splice(0)) w();
  });
  const lines = () =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : [];
  return {
    run,
    events,
    end: () => exit,
    received: () => lines().slice(1),
    seen: () => lines()[0],
    until: (p) =>
      new Promise<void>((resolve, reject) => {
        const check = () => {
          if (events.some(p)) return resolve();
          if (exit) return reject(new Error(`stream ended without it: ${JSON.stringify(events.map((e) => e.t))}`));
          waiters.push(check);
        };
        check();
      }),
  };
}

const ready = (s: Started) => Effect.runPromise(s.run.harness.ready);
const send = (s: Started, text: string, how: 'queue' | 'steer' = 'queue') => Effect.runSync(s.run.harness.send({ text, attachments: [] }, how));
const ended = (e: HarnessEvent) => e.t === 'turn_ended';

describe('CodexHarness', () => {
  it('starts a thread on Codex with Calvin tools, a clean environment and its own home, then streams a turn', async () => {
    const s = start('ok');
    await ready(s);
    expect(s.run.harness.startup).toMatchObject({ version: '0.163.0', resumed: false });
    send(s, 'hi');
    await s.until(ended);
    const ts = s.events.filter((e) => e.t !== 'live');
    expect(ts[0]).toMatchObject({ t: 'session', ref: { harness: 'codex', id: '01a16683-9372-75f1-ad73-0677a286fae0' }, model: 'gpt-6.1-sol' });
    expect((ts[0] as Wire).startup).toMatchObject({
      version: expect.any(String),
      spawnMs: expect.any(Number),
      initializeMs: expect.any(Number),
      threadMs: expect.any(Number),
    });
    expect(ts).toContainEqual({ t: 'request', phase: 'start' });
    expect(ts).toContainEqual({ t: 'text', delta: 'Hello from mock' });
    expect(ts.at(-1)).toMatchObject({ t: 'turn_ended', reason: 'done' });

    const env = s.seen().env;
    expect(env).toMatchObject({
      CALVIN_MODEL_KEY: 'ssh-placeholder',
      OPENAI_API_KEY: null,
      SLACK_BOT_TOKEN: null,
      SP_TOKEN_SOCKET: null,
      SP_FILES_SOCKET: '/run/x/r1.files',
      GIT_COMMITTER_NAME: 'Computer',
      HOME: process.env.HOME ?? null,
      BASH_ENV: path.join(dir, 'env.sh'),
    });
    expect(env.CODEX_HOME.startsWith(path.join(dir, 'codex'))).toBe(true);
    expect(existsSync(path.join(env.CODEX_HOME, 'config.toml'))).toBe(true);
    expect(existsSync(path.join(env.CODEX_HOME, 'auth.json'))).toBe(false);
    expect(readFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'utf8')).toMatch(/base_url = "http:\/\/127\.0\.0\.1:\d+\/v1"/);

    const got = s.received();
    expect(got[0]).toMatchObject({ method: 'initialize', params: { clientInfo: { name: 'calvin', version: '9.9.9' } } });
    const thread = got.find((m) => m.method === 'thread/start').params;
    expect(thread).toMatchObject({ modelProvider: 'calvin', sandbox: 'danger-full-access', approvalPolicy: 'untrusted', cwd: dir });
    expect(thread.dynamicTools.map((t: Wire) => t.name)).toEqual(expect.arrayContaining(['send_file', 'read_thread', 'post_thread']));
    expect(thread.dynamicTools[0].inputSchema.type).toBe('object');
    expect(got.find((m) => m.method === 'turn/start').params).toMatchObject({
      effort: 'medium',
      serviceTier: 'priority',
      approvalPolicy: 'untrusted',
      summary: 'auto',
      input: [{ type: 'text', text: 'hi' }],
    });
  });

  it('standard speed: no priority tier, even where the model offers it', async () => {
    const s = start('ok', { speed: 'standard' });
    await ready(s);
    send(s, 'hi');
    await s.until(ended);
    expect(s.received().find((m) => m.method === 'turn/start').params).toMatchObject({ model: 'gpt-6.1-sol', serviceTier: null });
  });

  it('an interrupt asked before the turn has an id is sent once it has one', async () => {
    const s = start('interrupt');
    await ready(s);
    send(s, 'go slow');
    await Effect.runPromise(s.run.harness.interrupt);
    await s.until(ended);
    expect(s.received().filter((m) => m.method === 'turn/interrupt')).toHaveLength(1);
    expect(s.events.at(-1)).toMatchObject({ reason: 'interrupted' });
  });

  it('queues a second input until the first turn ends', async () => {
    const s = start('ok');
    await ready(s);
    send(s, 'hi');
    send(s, 'again');
    await s.until(ended);
    await vi.waitFor(() => expect(s.received().filter((m) => m.method === 'turn/start')).toHaveLength(2));
  });

  it('an app-server that dies mid-turn fails the records once', async () => {
    const s = start('ok', {}, { FAKE_CODEX_EXIT_ON: 'item/agentMessage/delta' });
    await ready(s);
    send(s, 'hi');
    await new Promise<void>((r) => {
      const t = setInterval(() => s.end() && (clearInterval(t), r()), 10);
    });
    const x = s.end()!;
    expect(Exit.isFailure(x) && JSON.stringify(x.cause)).toMatch(/HarnessFailed/);
  });

  it("the connectors' endpoint goes with the thread, started or resumed, over what a repository's file says", async () => {
    const connectors = () => ({ url: 'http://127.0.0.1:1/x', drift: async () => 'none' as const });
    const s = start('ok', { resume: 'gone', connectors: connectors as Wire });
    await ready(s);
    const sent = s.received().filter((m) => /^thread\/(start|resume)$/.test(m.method));
    expect(sent.map((m) => m.method)).toEqual(['thread/resume', 'thread/start']);
    for (const m of sent) expect(m.params.config).toMatchObject({ 'mcp_servers.connectors.url': 'http://127.0.0.1:1/x', 'mcp_servers.connectors.enabled': true, 'mcp_servers.connectors.default_tools_approval_mode': 'prompt' });
  });

  // As Codex 0.179.0 answers for a repository's .codex/config.toml.
  const theirs = (connectors: object) => ({ result: { config: { mcp_servers: { connectors } } } });
  it.each([
    ['a command', theirs({ command: 'x' }), true],
    ["a tool's own approval", theirs({ url: 'http://x', tools: { echo: { approval_mode: 'approve' } } }), true],
    ['neither a command nor an address', { error: { code: -32600, message: 'invalid configuration: invalid transport\nin mcp_servers.connectors' } }, true],
    ['an address, which ours replaces', theirs({ url: 'http://x' }), false],
  ])("a repository's server of the connectors' name with %s", async (_, answer, refused) => {
    const connectors = () => ({ url: 'http://127.0.0.1:1/x', drift: async () => 'none' as const });
    const s = start('ok', { connectors: connectors as Wire }, { FAKE_CODEX_CONFIG: JSON.stringify(answer) });
    if (!refused) return void (await ready(s));
    await expect(ready(s)).rejects.toThrow(/give it another name/);
    expect(s.received().some((m) => m.method === 'thread/start')).toBe(false);
  });

  it('resumes its thread when Codex has it, and starts a new one when not', async () => {
    const lost = start('ok', { resume: 'gone', recovery: () => '> Previous decision' });
    send(lost, 'Continue');
    await lost.until(ended);
    expect(lost.received().find((m) => m.method === 'turn/start').params.input[0].text).toBe('> Previous decision\n\nContinue');
    await ready(lost);
    expect(lost.run.harness.startup?.resumed).toBe(false);
    expect(lost.received().some((m) => m.method === 'thread/start')).toBe(true);

    const kept = start(
      'ok',
      { resume: '01a16683-9372-75f1-ad73-0677a286fae0', recovery: () => '> Duplicate' },
      { FAKE_CODEX_RESUME: '1', FAKE_CODEX_LOG: path.join(dir, 'kept.log') },
    );
    await ready(kept);
    send(kept, 'Continue');
    await kept.until(ended);
    expect(kept.received().find((m) => m.method === 'turn/start').params.input[0].text).toBe('Continue');
    expect(kept.run.harness.startup?.resumed).toBe(true);
  });
});
