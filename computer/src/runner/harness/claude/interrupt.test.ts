// Work 172: interrupting a turn (the stop button, a `!!` steer, a declined
// tool call) stops that turn only; the session's background agents keep
// running, and stopping one on purpose tells the session. Drives the real
// Claude Code with the runner's own options (startHarness) against a scripted
// stand-in for the Anthropic API, so it needs no model and no credential.

import { createSdkMcpServer, type CanUseTool, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Inbox } from './inbox.js';
import { startHarness } from './process.js';

type Block = { type: string; text?: string; content?: unknown; tool_use_id?: string };
type Msg = { role: string; content: string | Block[] };
const textOf = (c: unknown): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((b: Block) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? textOf(b.content) : '')).join('\n') : '';

const AGENT = 'HEARTBEAT-AGENT';
/** Every user text the main thread's requests carried, to see what the session was told. */
const told: string[] = [];

/** The model: the main thread starts a background agent and a long foreground command; the agent beats into a file. */
function reply(body: { messages?: Msg[]; tools?: { name: string }[] }, beat: (cwd: string) => string) {
  const msgs = body.messages ?? [];
  const all = msgs.map((m) => textOf(m.content)).join('\n');
  const fresh = !msgs.some((m) => m.role === 'assistant'); // the request that opens a conversation
  const cwd = /cwd=(\S+)/.exec(all)?.[1] ?? '';
  if (all.includes(AGENT)) {
    if (!fresh) return { text: 'done' };
    return { calls: [{ name: 'Bash', input: { command: `for i in $(seq 1 120); do echo x >> ${beat(cwd)}; sleep 0.25; done`, description: 'beat' } }] };
  }
  told.push(msgs.filter((m) => m.role === 'user').map((m) => textOf(m.content)).join('\n'));
  if (!fresh || !all.includes('START')) return { text: 'ok' };
  const agent = body.tools?.find((t) => t.name === 'Agent' || t.name === 'Task')?.name ?? 'Agent';
  return {
    calls: [
      { name: agent, input: { description: 'heartbeat', prompt: `${AGENT} cwd=${cwd}`, subagent_type: 'general-purpose', run_in_background: true } },
      { name: 'Bash', input: { command: 'sleep 60 && touch slept', description: 'long foreground step' } },
    ],
  };
}

function fakeModel(beat: (cwd: string) => string) {
  let n = 0;
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const json = (v: unknown) => (res.writeHead(200, { 'content-type': 'application/json' }), res.end(JSON.stringify(v)));
      if (req.url?.startsWith('/v1/messages/count_tokens')) return json({ input_tokens: 10 });
      const body = raw ? JSON.parse(raw) : {};
      const a: { text?: string; calls?: { name: string; input: unknown }[] } = body.stream ? reply(body, beat) : { text: 'ok' };
      const content = a.calls
        ? a.calls.map((c) => ({ type: 'tool_use', id: `toolu_${++n}`, name: c.name, input: c.input }))
        : [{ type: 'text', text: a.text }];
      const stop_reason = a.calls ? 'tool_use' : 'end_turn';
      const msg = { id: `msg_${++n}`, type: 'message', role: 'assistant', model: body.model, content, stop_reason, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } };
      if (!body.stream) return json(msg);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      ev('message_start', { message: { ...msg, content: [], stop_reason: null } });
      content.forEach((b, index) => {
        if (b.type === 'tool_use') {
          const { input, ...start } = b as { input: unknown };
          ev('content_block_start', { index, content_block: { ...start, input: {} } });
          ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
        } else {
          ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
          ev('content_block_delta', { index, delta: { type: 'text_delta', text: (b as { text: string }).text } });
        }
        ev('content_block_stop', { index });
      });
      ev('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } });
      ev('message_stop', {});
      res.end();
    });
  });
}

const BEAT = 'beat.txt';
const beats = (cwd: string) => (existsSync(path.join(cwd, BEAT)) ? readFileSync(path.join(cwd, BEAT), 'utf8').split('\n').filter(Boolean).length : 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, what: string, ms = 20_000) {
  for (const end = Date.now() + ms; !ok(); await sleep(100)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}

const user = (text: string) => ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }) as SDKUserMessage;

/** One session: starts the agent and the long step, and records what Claude Code reports. */
function session(canUseTool: CanUseTool) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'interrupt-test-'));
  const inbox = new Inbox();
  const q: Query = startHarness(inbox, {
    cwd,
    mode: 'default',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    fast: false,
    canUseTool,
    calvin: createSdkMcpServer({ name: 'calvin', tools: [] }),
  });
  const seen: SDKMessage[] = [];
  const pump = (async () => {
    for await (const m of q) seen.push(m);
  })().catch(() => {});
  inbox.push(user(`START cwd=${cwd}`));
  const agentId = () => {
    const m = seen.find((m) => m.type === 'system' && m.subtype === 'task_started' && m.task_type === 'local_agent');
    return m?.type === 'system' && m.subtype === 'task_started' ? m.task_id : undefined;
  };
  const ended = (id: string) => seen.some((m) => m.type === 'system' && m.subtype === 'task_notification' && m.task_id === id);
  const results = () => seen.filter((m) => m.type === 'result').length;
  return { cwd, q, inbox, seen, agentId, ended, results, close: () => (q.close(), pump) };
}

/** Runs one interrupt in the middle of the long step and checks the agent kept beating after the turn ended. */
async function survives(how: (s: ReturnType<typeof session>) => Promise<void>, canUseTool: CanUseTool = async (_n, input) => ({ behavior: 'allow', updatedInput: input })) {
  const s = session(canUseTool);
  try {
    await until(() => !!s.agentId() && beats(s.cwd) >= 2, 'the background agent to beat');
    await how(s);
    await until(() => s.results() >= 1, 'the interrupted turn to end');
    const at = beats(s.cwd);
    await sleep(2000);
    expect(s.ended(s.agentId()!)).toBe(false);
    expect(beats(s.cwd)).toBeGreaterThan(at + 3);
    return s;
  } catch (e) {
    await s.close();
    throw e;
  }
}

const saved: Record<string, string | undefined> = {};
let server: http.Server;

beforeAll(async () => {
  server = fakeModel((cwd) => path.join(cwd, BEAT));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const env: Record<string, string | undefined> = {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ANTHROPIC_API_KEY: 'test',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // The runner's own credentials, when this runs inside a session.
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    ANTHROPIC_UNIX_SOCKET: undefined,
    CLAUDECODE: undefined,
    CLAUDE_CODE_ENTRYPOINT: undefined,
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  server?.close();
});

describe('an interrupt stops the turn, not its background agents (work 172)', { timeout: 60_000 }, () => {
  it('the stop button; stopping the agent on purpose then tells the session', async () => {
    const s = await survives((s) => s.q.interrupt().then(() => {}));
    try {
      const id = s.agentId()!;
      await s.q.stopTask(id);
      await until(() => s.ended(id), 'the stopped agent to report');
      await until(() => told.some((t) => t.includes(id)), 'the session to be told');
      const at = beats(s.cwd);
      await sleep(1000);
      expect(beats(s.cwd)).toBeLessThanOrEqual(at + 1);
    } finally {
      await s.close();
    }
  });

  it('a `!!` steer: an interrupt, then the message', async () => {
    const s = await survives(async (s) => {
      await s.q.interrupt();
      s.inbox.push(user('never mind'));
    });
    await s.close();
  });

  it('a declined tool call', async () => {
    let decline!: () => void;
    const declined = new Promise<void>((r) => (decline = r));
    // Asks for the long step wait for the person; declining it is Session.interrupt(): the ask closes, then the turn stops.
    const canUseTool: CanUseTool = async (_n, input) =>
      String((input as { command?: string }).command).startsWith('sleep')
        ? declined.then(() => ({ behavior: 'deny', message: 'Interrupted by the user.', interrupt: true }))
        : { behavior: 'allow', updatedInput: input };
    const s = await survives(async (s) => {
      decline();
      await s.q.interrupt();
    }, canUseTool);
    await s.close();
  });
});
