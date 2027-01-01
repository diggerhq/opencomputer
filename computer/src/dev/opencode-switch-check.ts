// Exercise a real OpenCode server and Claude Code with disposable state and two
// local inference endpoints. No account, credential, repository or cloud needed.
// Run with OpenCode 2.7.0 and Claude Code 2.1.322 on PATH:
// npx tsx src/dev/opencode-switch-check.ts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const home = await mkdtemp(path.join(tmpdir(), 'opencode-switch-'));
const seen: { route: string; body: string }[] = [];
const server = createServer(async (req, res) => {
  const route = req.url?.split('?')[0];
  if (req.method !== 'POST' || (route !== '/v1/messages' && route !== '/v1/responses')) {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  seen.push({ route, body });
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type: string, fields: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  if (route === '/v1/messages') {
    const message = { id: 'msg_' + seen.length, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 12, output_tokens: 1 } };
    send('message_start', { message });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'first-reply' } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } });
    send('message_stop', {});
  } else {
    const item = { id: 'msg_2', type: 'message', status: 'in_progress', role: 'assistant', content: [] };
    const done = { ...item, status: 'completed', content: [{ type: 'output_text', text: 'second-reply', annotations: [] }] };
    const response = { id: 'resp_2', object: 'response', model: 'gpt-6.3-astra', created_at: 1798827391, status: 'in_progress', output: [] };
    send('response.created', { response });
    send('response.output_item.added', { output_index: 0, item });
    send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: 'second-reply' });
    send('response.output_item.done', { output_index: 0, item: done });
    send('response.completed', { response: { ...response, status: 'completed', output: [done], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } });
  }
  res.end();
});

await new Promise<void>((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve));
const addr = server.address();
assert(addr && typeof addr !== 'string');
const url = 'http://127.0.0.1:' + addr.port;
const env = {
  HOME: home, PATH: process.env.PATH, OPENCODE_DISABLE_MODELS_FETCH: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_OAUTH_TOKEN: 'test-placeholder', ANTHROPIC_BASE_URL: url,
};
const run = async (...args: string[]) => (await promisify(execFile)('opencode', args, { cwd: home, env, timeout: 30_000 })).stdout;
try {
  const settings = { apiKey: 'test-placeholder', baseURL: url + '/v1', transport: 'http' };
  await writeFile(path.join(home, 'opencode.json'), JSON.stringify({ providers: { openai: { settings } } }));
  await run('auth', 'login', 'claude-agent');
  let id = '';
  for (const [model, prompt, reply] of [
    ['claude-agent/opus', 'first-request', 'first-reply'],
    ['openai/gpt-6.3-astra', 'second-request', 'second-reply'],
    ['claude-agent/opus', 'third-request', 'first-reply'],
  ] as const) {
    const events = await run('run', '--format', 'json', '-m', model, ...(id ? ['-s', id] : ['--title', 'switch']), prompt);
    const parts = events.trim().split('\n').map((line) => JSON.parse(line) as { type: string; sessionID: string; part?: { text?: string } });
    assert(parts.some((e) => e.type === 'text' && e.part?.text === reply), events);
    id ||= parts[0].sessionID;
    assert(id && parts.every((e) => e.sessionID === id));
  }
  assert.deepEqual(seen.map((r) => r.route), ['/v1/messages', '/v1/responses', '/v1/messages']);
  for (const [i, r] of seen.entries()) {
    const history = ['first-request', 'first-reply', 'second-request', 'second-reply', 'third-request'].slice(0, 2 * i + 1);
    for (const marker of history) assert(r.body.includes(marker), 'missing ' + marker + ' at ' + r.route);
  }
  console.log('Claude → GPT → Claude kept all messages in one OpenCode session (mock inference).');
} finally {
  server.close();
  await run('service', 'stop').finally(() => rm(home, { recursive: true, force: true }));
}
