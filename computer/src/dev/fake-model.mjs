// A stand-in for the Anthropic API that calls a tool when the person's
// message asks for one, so a dev check can drive the real runner and the real
// Agent SDK through a tool call with no model and no credential
// (sandbox-check.ts runs it inside a session's container, whose loopback is
// the only address the session's harness and this can share; or, with a key
// and a certificate, over https on a host, as the upstream of a profile of
// oc-modelproxy: sandbox-check-model.ts):
//   node src/dev/fake-model.mjs <port> [<key.pem> <cert.pem>]
//
// A message whose text has `call <tool> <json>` is answered with a `tool_use`
// of the offered tool whose name is `<tool>` or ends in `__<tool>`; the
// request that carries its result is answered `done`, and the result's text
// is kept. `GET /calls` returns what was kept: `[{ tool, input, result }]`.
// `GET /turns` returns, for each turn's request, the text of its person's
// messages, earlier ones too (a resumed transcript).
//
// A message can script a whole turn, steps joined by ` then `, each a
// `call <tool> <json>` or `say <n> words over <s>s`: one step per request of
// the turn, in order (a tool's result brings the next), and `done` after the
// last. `say` streams its words one per event, evenly over the time given, so
// a replay's text arrives the same way every run (selfhost/replay).
//
// Invariants: plain Node, no dependency, no file written: it runs from a
// release mounted read-only. It listens on 127.0.0.1 only.

import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const port = Number(process.argv[2]);
const [key, cert] = process.argv.slice(3);
if (!port || (key && !cert)) {
  console.error('usage: fake-model.mjs <port> [<key.pem> <cert.pem>]');
  process.exit(2);
}

/** @type {{ tool: string, input: unknown, result?: string }[]} */
const calls = [];
/** @type {string[]} */
const turns = [];

const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? textOf(b.content) : '')).join('\n') : '';

const STEP = /(?:call [A-Za-z_]+ \{|say \d+ words over [\d.]+ ?s)/;
const SAY = /^say (\d+) words over ([\d.]+) ?s/;
const WORDS = 'the quick brown fox jumps over the lazy dog and then rests beside a quiet river'.split(' ');

/** The steps a person's text asks for: its last line that has one (a session begun anew quotes its earlier messages first), split where the next step begins. */
function steps(text) {
  const line = text.split('\n').filter((l) => STEP.test(l)).at(-1);
  return line ? line.slice(line.search(STEP)).split(/ then (?=call [A-Za-z_]+ \{|say \d+ words)/) : [];
}

/** What the model "says" to a request body: a tool call, words over a time, or a word. */
function answer(j) {
  const users = (j.messages ?? []).filter((m) => m.role === 'user');
  const isResult = (m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result');
  const asked = users.findLastIndex((m) => !isResult(m));
  const results = users.slice(asked + 1).filter(isResult);
  const result = results.at(-1)?.content.find((b) => b.type === 'tool_result');
  if (result) {
    const call = calls.find((c) => c.id === result.tool_use_id);
    if (call) call.result = textOf(result.content);
  }
  const step = steps(textOf(users[asked]?.content))[results.length];
  if (!step) return { text: result ? 'done' : 'ok' };
  const say = SAY.exec(step);
  if (say) return { words: Number(say[1]), over: Number(say[2]) * 1000 };
  const m = /^call ([A-Za-z_]+) (\{.*\})\s*$/.exec(step);
  const tool = m && (j.tools ?? []).find((t) => t.name === m[1] || t.name.endsWith(`__${m[1]}`));
  if (!tool) return { text: result ? 'done' : 'ok' };
  const call = { id: `toolu_${calls.length + 1}`, tool: tool.name, input: JSON.parse(m[2]) };
  calls.push(call);
  return { call };
}

/** `a.words` words, one per event, the first now and the last at `a.over` ms; then `end`. */
function say(a, ev, end) {
  const began = Date.now();
  let i = 0;
  const next = () => {
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `${i ? ' ' : ''}${WORDS[i % WORDS.length]}` } });
    if (++i >= a.words) return end();
    setTimeout(next, Math.max(0, began + (a.over * i) / Math.max(1, a.words - 1) - Date.now()));
  };
  next();
}

const handle = (req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = (code, v) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(v)));
    if (req.method === 'GET' && req.url === '/turns') return json(200, turns);
    if (req.method === 'GET' && req.url === '/calls') return json(200, calls.map(({ tool, input, result }) => ({ tool, input, result })));
    if (!req.url?.startsWith('/v1/messages')) return json(404, { type: 'error', error: { type: 'not_found_error', message: 'not found' } });
    if (req.url.startsWith('/v1/messages/count_tokens')) return json(200, { input_tokens: 10 });
    const j = body ? JSON.parse(body) : {};
    if (j.stream) turns.push((j.messages ?? []).filter((m) => m.role === 'user').map((m) => textOf(m.content)).join('\n'));
    const a = j.stream ? answer(j) : { text: 'ok' }; // only a turn streams; the side requests (a title) get a word
    const content = a.call ? [{ type: 'tool_use', id: a.call.id, name: a.call.tool, input: a.call.input }] : [{ type: 'text', text: a.text ?? '' }];
    const stop_reason = a.call ? 'tool_use' : 'end_turn';
    const msg = { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: j.model, content, stop_reason, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } };
    if (!j.stream) return json(200, msg);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (type, d) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    ev('message_start', { message: { ...msg, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } });
    const end = () => {
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: a.words ?? 1 } });
      ev('message_stop', {});
      res.end();
    };
    if (a.call) {
      ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: a.call.id, name: a.call.tool, input: {} } });
      ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(a.call.input) } });
    } else {
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      if (a.words) return say(a, ev, end);
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: a.text } });
    }
    end();
  });
};
const server = key ? https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, handle) : http.createServer(handle);
server.listen(port, '127.0.0.1');
